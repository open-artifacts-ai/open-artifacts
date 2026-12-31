import { z } from "zod";
import { AgentReceiptSchema } from "./agent-actions.js";
import { AssistantAvatarSchema } from "./assistant-identity.js";
import { DEFAULT_RUNTIME_FLAGS, RuntimeFlagsSchema } from "./flags.js";
import { FORMATS, type Format, STORED_FORMATS } from "./formats.js";
import { PlanViewSchema } from "./hosted/billing.js";
import {
  ArtifactCanSchema,
  FeaturesSchema,
  IdentityProviderSchema,
  InstanceDirectorySchema,
  InstanceSignInSchema,
  MeAuthSchema,
  MemberStatusSchema,
  MeNoticesSchema,
  MySpaceSchema,
  RestrictionSchema,
  SignInProviderIdSchema,
  SpaceRefSchema,
  TierSchema,
} from "./hosted/core.js";
import { isId } from "./ids.js";
import {
  INLINE_TOO_LARGE_MESSAGE,
  LIMITS,
  VERSIONS_PAGE_SIZE,
} from "./limits.js";
import { OnboardingWizardStateSchema } from "./onboarding-wizard.js";
import { findCaseCollision, normalizePath } from "./paths.js";
import { PersonHandleSchema } from "./person-handle.js";
import {
  LivePresentationStateSchema,
  PresenterNotesEntriesSchema,
  PresenterNotesSchema,
} from "./slides.js";
import { isValidSlug, SLUG_MAX_LENGTH } from "./slug.js";
import { STREAM_MAX_CAPABILITY_NAMES, StreamNameSchema } from "./streams.js";
import { utf8Exceeds } from "./utf8.js";
import {
  PRESENCE_ACTIVITY_MAX,
  PresenceFrameSchema,
  PresenceKeySchema,
} from "./viewer-presence.js";

export const VisibilitySchema = z.enum(["private", "team", "public"]);
export type Visibility = z.infer<typeof VisibilitySchema>;
/**
 * #681: who may change an artifact's live data. "viewers" (default): anyone
 * who can view it, anonymous visitors of a public artifact included.
 * "editors": editor level and up (owner, Editor shares, space editors and
 * managers); others get 403 data_editors_only.
 */
export const DataWritersSchema = z.enum(["viewers", "editors"]);

/** #2080: who may post comments when they are on. */
export const CommentersSchema = z.enum(["everyone", "signed-in"]);
export type Commenters = z.infer<typeof CommentersSchema>;
/** #2080: the `comments` input: on/off, or a named setting ("off" is off). */
export const CommentsSettingSchema = z
  .union([z.boolean(), z.enum(["everyone", "signed-in", "off"])])
  .describe(
    'Comments: "everyone" (anyone who can open it may comment), "signed-in" (visitors who aren\'t logged in read but cannot post; the default for new artifacts), or "off". true turns comments on and keeps who may comment; false is off.',
  );
export type CommentsSetting = z.infer<typeof CommentsSettingSchema>;
/** #2080: a `comments` input as the stored pair; a field is absent when the input leaves it alone. */
export function commentsSettingOf(v: CommentsSetting | undefined): {
  comments?: boolean;
  commenters?: Commenters;
} {
  if (v === undefined) return {};
  if (typeof v === "boolean") return { comments: v };
  if (v === "off") return { comments: false };
  return { comments: true, commenters: v };
}
export type DataWriters = z.infer<typeof DataWritersSchema>;

/**
 * #681 input compatibility: `dataWriters` wins; else allowAnonymousWrites
 * true is "viewers", false is "editors" when the resulting visibility is
 * public (ignored otherwise). Undefined: leave the setting as it is.
 */
export function resolveDataWriters(
  i: { dataWriters?: DataWriters; allowAnonymousWrites?: boolean },
  visibility: string | undefined,
): DataWriters | undefined {
  if (i.dataWriters !== undefined) return i.dataWriters;
  if (i.allowAnonymousWrites === true) return "viewers";
  if (i.allowAnonymousWrites === false && visibility === "public")
    return "editors";
  return undefined;
}
export const RoleSchema = z.enum(["owner", "admin", "member", "guest"]);
export type Role = z.infer<typeof RoleSchema>;
/** Viewer reads, Commenter may also comment, and Editor may publish versions. */
export const ShareRoleSchema = z.enum(["viewer", "commenter", "editor"]);
export type ShareRole = z.infer<typeof ShareRoleSchema>;

/** Names used in the sharing menu, title bar and email. */
export function shareRoleLabel(role: ShareRole): string {
  return { viewer: "Viewer", commenter: "Commenter", editor: "Editor" }[role];
}
/**
 * The caller's level on one artifact. "owner": the personal owner only;
 * "manager": a space manager on a shared-space artifact (same actions as owner
 * except transfer). Hosted M1; older servers never send "manager".
 */
export const AccessLevelSchema = z.enum([
  "owner",
  "editor",
  "viewer",
  "manager",
]);
export type AccessLevel = z.infer<typeof AccessLevelSchema>;
export const IdSchema = z.string().refine(isId, "invalid id");

export const FormatSchema = z.enum(FORMATS);

export const CapabilitiesSchema = z.object({
  // Older summaries have no agent key. Resolve omission to false on read.
  agent: z.boolean().default(false).optional(),
  db: z.boolean().default(false),
  viewer: z.boolean().default(false),
  storage: z.boolean().default(false),
  streams: z
    .array(StreamNameSchema)
    .max(STREAM_MAX_CAPABILITY_NAMES)
    .optional(),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

export const CapabilitiesPatchSchema = z.strictObject({
  // Partial updates must preserve an existing opt-in when changing another key.
  agent: z.boolean().optional(),
  db: z.boolean().optional(),
  viewer: z.boolean().optional(),
  storage: z.boolean().optional(),
  streams: z
    .array(StreamNameSchema)
    .max(STREAM_MAX_CAPABILITY_NAMES)
    .optional(),
});
export type CapabilitiesPatch = z.infer<typeof CapabilitiesPatchSchema>;

/**
 * `email` is null for anonymous viewers (no session, no Bearer) of public
 * artifacts. A stored value, never input: after a directory deletion it is
 * `removed+<id>@invalid`, on authorship that outlives the address.
 */
export const UserRefSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  /** #4281: the owner's @handle, when set. Absent from older servers. */
  handle: z.string().nullable().optional(),
});
export type UserRef = z.infer<typeof UserRefSchema>;

/**
 * An agent that published. For a token (PAT) publish `name` is the token's
 * label, which only the token's owner (the version's createdBy) sees; every
 * other viewer gets "<owner name>'s agent" with `masked: true` (no list
 * filter matches it). When the owner's row was deleted, every viewer gets
 * "A member's agent" with `masked: true`. An OAuth client's name shows as is.
 */
export const AgentRefSchema = z.object({
  name: z.string(),
  version: z.string().nullable(),
  /** Set only when `name` is a stand-in: "<owner name>'s agent" or "A member's agent". */
  masked: z.literal(true).optional(),
  /**
   * #2118: set on a version's agent when the publish was bus-linked and the
   * viewer is no outsider. Absent: unlinked, an outsider, or an older server.
   */
  linked: z.boolean().optional(),
  /** A linked agent only: its product (for example "Claude Code"), from the bus. */
  product: z.string().optional(),
  /** A linked agent with an unknown hub kind: its tidied kind token (agy S6). */
  appKind: z.string().optional(),
  /** A linked agent only: its face. `color` is a presence palette index. */
  animal: z
    .object({ id: z.string(), color: z.number().int().min(0) })
    .optional(),
  /** Server-verified hosted built-in agent flag (#5211). */
  hosted: z.literal(true).optional(),
  /** Server-verified model identifier for hosted built-in agent actions (#5211). */
  model: z.string().optional(),
});
export type AgentRef = z.infer<typeof AgentRefSchema>;

export const FileEntrySchema = z.object({
  path: z.string(),
  size: z.number().int(),
  contentType: z.string(),
});
export type FileEntry = z.infer<typeof FileEntrySchema>;

export const InlineFileSchema = z.union([
  z.string(),
  z.object({ base64: z.string() }),
  z.object({ uploadId: z.string() }),
]);
export type InlineFile = z.infer<typeof InlineFileSchema>;

/**
 * Strictly-typed single file entry for `publish_artifact.fileEntries` (#6131).
 * Avoids `additionalProperties`-only maps that strict MCP hosts strip.
 * Each item must provide exactly one of `content`, `base64`, or `uploadId`.
 */
export const PublishFileEntrySchema = z
  .strictObject({
    path: z.string().min(1),
    content: z.string().optional(),
    base64: z.string().optional(),
    uploadId: z.string().min(1).optional(),
  })
  .superRefine((entry, ctx) => {
    const count =
      (entry.content !== undefined ? 1 : 0) +
      (entry.base64 !== undefined ? 1 : 0) +
      (entry.uploadId !== undefined ? 1 : 0);
    if (count !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          count === 0
            ? "Each fileEntries item must provide exactly one of content, base64, or uploadId"
            : "Each fileEntries item must provide only one of content, base64, or uploadId",
      });
    }
  });
export type PublishFileEntry = z.infer<typeof PublishFileEntrySchema>;

/** Converts typed `fileEntries` into a null-prototype `files` record (#6131). */
export function fileEntriesToFiles(
  entries: readonly PublishFileEntry[],
): Record<string, InlineFile> {
  const out = Object.create(null) as Record<string, InlineFile>;
  for (const item of entries) {
    if (item.content !== undefined) out[item.path] = item.content;
    else if (item.base64 !== undefined)
      out[item.path] = { base64: item.base64 };
    else if (item.uploadId !== undefined)
      out[item.path] = { uploadId: item.uploadId };
  }
  return out;
}

/** One small edit (#1540): `old` must occur exactly once in the text as it stands at that step. */
export const PublishEditSchema = z.strictObject({
  old: z.string().min(1),
  new: z.string(),
});
export type PublishEdit = z.infer<typeof PublishEditSchema>;
/** Most edits in one publish. */
export const MAX_EDITS = 64;

const publishShape = <T extends z.ZodType<Exclude<Format, "design">>>(
  format: T,
) =>
  z.strictObject({
    id: z.string().optional(),
    /**
     * #4263: optional idempotency key for imports, unique per owner. A publish
     * with a key the owner already used publishes a new version of that
     * artifact instead of creating another. Refused with a clean error unless
     * `artifacts.react_runtime` or `onboarding.context_bootstrap` is on. A
     * `local:` key (#5643) never changes an existing page's settings or place.
     */
    importKey: z.string().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    format: format.optional(),
    content: z.string().optional(),
    files: z.record(z.string(), InlineFileSchema).optional(),
    /** Typed list form of `files` for strict JSON Schema hosts (#6131). */
    fileEntries: z
      .array(PublishFileEntrySchema)
      .min(1)
      .max(LIMITS.filesPerVersion)
      .optional(),
    /** Single-file `create_upload` shortcut; resolves path from `entry` or the upload's stored path (#6131). */
    uploadId: z.string().min(1).optional(),
    entry: z.string().optional(),
    language: z.string().optional(),
    message: z.string().max(500).optional(),
    /** Editor-only, versioned speaker notes; never included in bundle files. */
    presenterNotes: PresenterNotesSchema.optional(),
    /** Typed list form of `presenterNotes` for strict JSON Schema hosts (#6131). */
    presenterNotesEntries: PresenterNotesEntriesSchema.optional(),
    visibility: VisibilitySchema.optional(),
    capabilities: CapabilitiesPatchSchema.optional(),
    /** #681: who may change live data. Wins over allowAnonymousWrites. */
    dataWriters: DataWritersSchema.optional(),
    /** Deprecated (#681): true means dataWriters "viewers"; false, "editors" on a public artifact. */
    allowAnonymousWrites: z.boolean().optional(),
    /**
     * #682, #2080: switch the built-in comments layer, and who may post (owner
     * and managers). A boolean is on/off (true keeps the current commenters); a
     * string sets both: "everyone" | "signed-in" (on) or "off".
     */
    comments: CommentsSettingSchema.optional(),
    /**
     * Hosted M1: the space to create the artifact in (default: the caller's
     * personal space). Create only: with the id of an existing artifact it is
     * 400 use_move. A space the caller can't publish to is 403
     * space_forbidden; so is any create by a capped caller.
     */
    spaceId: z.string().optional(),
    /**
     * #1499: the folder to create the artifact in (it fixes the space; a
     * `spaceId` naming another space is 400 folder_space_mismatch). Create
     * only: with the id of an existing artifact it is 400 use_move.
     */
    folderId: z.string().optional(),
    /**
     * #1499 Slice 2A: slash-separated path of an existing non-sealed folder
     * (e.g. "Engineering/RFCs") in the target space. Create only. Never resolves sealed folders.
     */
    folderPath: z.string().max(500).optional(),
    /**
     * #1499 Slice 2A: when true on create (without folderId/folderPath),
     * automatically file into the best-matching non-sealed folder in the target
     * space when confidence is sufficient. Strictly never files into sealed folders.
     */
    autoFile: z.boolean().optional(),
    /**
     * #1216: publish only if this is still the artifact's current version, else
     * 409 version_conflict (the message gives the current version). Needs `id`.
     * A settings-only publish with it is 400 (it creates no version).
     */
    expectedVersion: z.number().int().min(1).optional(),
    /**
     * #1540: small edits to the current version's entry file (html, markdown or
     * code), applied in order; each `old` must occur exactly once at its step,
     * else 400 edit_failed and nothing is published. Needs `id`; not with
     * content, files, entry, format or language. Takes the current version as
     * its expectedVersion; other files are reused unchanged.
     */
    edits: z.array(PublishEditSchema).min(1).max(MAX_EDITS).optional(),
  });
const PublishFormatSchema = FormatSchema.exclude(["design"]);
const PublishShape = publishShape(PublishFormatSchema);

const refinePublish =
  (tool: boolean) =>
  (v: z.infer<typeof PublishShape>, ctx: z.RefinementCtx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    const hasContent = v.content !== undefined;
    const hasFiles = v.files !== undefined;
    const hasFileEntries = v.fileEntries !== undefined;
    // The MCP tool takes no payload with an id: a settings-only update (#681 D),
    // checked by the server (publishSettings).
    const hasEdits = v.edits !== undefined;
    const payloadKeys = (
      ["content", "files", "fileEntries", "uploadId"] as const
    ).filter((k) => v[k] !== undefined);
    const hasPayload = payloadKeys.length > 0;
    const hasBundle = hasFiles || hasFileEntries;
    if (
      v.presenterNotes !== undefined &&
      v.presenterNotesEntries !== undefined
    ) {
      issue(
        "Provide either presenterNotes or presenterNotesEntries, not both",
        ["presenterNotesEntries"],
      );
    }
    if (v.presenterNotes !== undefined) {
      if (v.format !== "slides")
        issue("presenterNotes require explicit format: slides", [
          "presenterNotes",
        ]);
      if (!hasBundle)
        issue("presenterNotes require a complete Slides files bundle", [
          "presenterNotes",
        ]);
    }
    if (v.presenterNotesEntries !== undefined) {
      if (v.format !== "slides")
        issue("presenterNotesEntries require explicit format: slides", [
          "presenterNotesEntries",
        ]);
      if (!hasBundle)
        issue("presenterNotesEntries require a complete Slides files bundle", [
          "presenterNotesEntries",
        ]);
    }
    const settingsOnly = tool && v.id !== undefined && !hasPayload && !hasEdits;
    // #1100: a new doc may start empty (no content).
    const emptyDoc =
      v.format === "doc" && v.id === undefined && !hasPayload && !hasEdits;
    if (hasEdits) {
      if (v.id === undefined) issue("edits need an id", ["edits"]);
      for (const k of [
        "content",
        "files",
        "fileEntries",
        "uploadId",
        "entry",
        "format",
        "language",
      ] as const)
        if (v[k] !== undefined) issue(`edits can't be combined with ${k}`, [k]);
    } else if (payloadKeys.length > 1) {
      issue("Provide exactly one of content, files, fileEntries, or uploadId", [
        payloadKeys[1] ?? "files",
      ]);
    } else if (!hasPayload && !settingsOnly && !emptyDoc) {
      issue("Provide exactly one of content, files, fileEntries, or uploadId", [
        "content",
      ]);
    }
    if (
      v.id === undefined &&
      v.title === undefined &&
      !(v.format === "doc" && hasPayload) &&
      !(
        v.format === "markdown" &&
        typeof v.content === "string" &&
        /^---\r?\n/.test(v.content)
      )
    ) {
      issue("title is required when id is absent", ["title"]);
    }
    if (v.expectedVersion !== undefined && v.id === undefined)
      issue("expectedVersion needs an id", ["expectedVersion"]);
    if (v.id !== undefined && !isId(v.id))
      issue("id is not a valid artifact id", ["id"]);
    if (hasContent && v.format === undefined && v.entry === undefined) {
      issue("content requires format or entry", ["format"]);
    }
    if (
      !tool &&
      v.content !== undefined &&
      utf8Exceeds(v.content, LIMITS.inlineBytes)
    ) {
      issue(INLINE_TOO_LARGE_MESSAGE, ["content"]);
    }
    const normalized = new Map<string, string>();
    if (v.files !== undefined) {
      const keys = Object.keys(v.files);
      if (keys.length === 0) issue("files must not be empty", ["files"]);
      if (keys.length > LIMITS.filesPerVersion) {
        issue(`files exceeds ${LIMITS.filesPerVersion} entries`, ["files"]);
      }
      for (const key of keys) {
        const r = normalizePath(key);
        if (!r.ok)
          issue(`Invalid file path "${key}": ${r.error}`, ["files", key]);
        else {
          const prev = normalized.get(r.path);
          if (prev !== undefined) {
            issue(
              `Duplicate file path: "${prev}" and "${key}" both normalize to "${r.path}"`,
              ["files", key],
            );
          } else normalized.set(r.path, key);
        }
      }
      const pair = findCaseCollision([...normalized.keys()]);
      if (pair)
        issue(`Case-colliding file paths: "${pair[0]}" and "${pair[1]}"`, [
          "files",
        ]);
    } else if (v.fileEntries !== undefined) {
      for (const [idx, item] of v.fileEntries.entries()) {
        const key = item.path;
        const r = normalizePath(key);
        if (!r.ok) {
          issue(`Invalid file path "${key}": ${r.error}`, [
            "fileEntries",
            idx,
            "path",
          ]);
        } else {
          const prev = normalized.get(r.path);
          if (prev !== undefined) {
            issue(
              `Duplicate file path: "${prev}" and "${key}" both normalize to "${r.path}"`,
              ["fileEntries", idx, "path"],
            );
          } else normalized.set(r.path, key);
        }
      }
      const pair = findCaseCollision([...normalized.keys()]);
      if (pair)
        issue(`Case-colliding file paths: "${pair[0]}" and "${pair[1]}"`, [
          "fileEntries",
        ]);
    }
    if (v.entry !== undefined) {
      const r = normalizePath(v.entry);
      if (!r.ok) issue(`Invalid entry "${v.entry}": ${r.error}`, ["entry"]);
      else if (hasBundle && !normalized.has(r.path)) {
        issue(
          `entry "${v.entry}" is not a key of ${hasFiles ? "files" : "fileEntries"}`,
          ["entry"],
        );
      }
    }
  };

export const PublishInputSchema = PublishShape.superRefine(
  refinePublish(false),
);
/**
 * PublishInputSchema for the MCP tool: no inline-size check (the SDK turns
 * schema failures into InvalidParams, so oversize content is left to the
 * server's planFiles: 413 too_large, INLINE_TOO_LARGE_MESSAGE), and `id`
 * with neither content nor files passes (a settings-only update, #681 D).
 */
export const PublishToolInputSchema = PublishShape.superRefine(
  refinePublish(true),
);
/**
 * PublishToolInputSchema without the doc format: tools/list and the skill list
 * only the formats that can be created, and format "doc" is refused with
 * DOCS_UNAVAILABLE_MESSAGE (#1100).
 */
/** A publish names the doc format before docs can be created at all (#1100). */
export const DOCS_UNAVAILABLE_MESSAGE =
  "Docs aren't available yet. Publish markdown instead, or leave format out.";
export const PublishToolInputNoDocSchema = publishShape(
  z.enum(
    [...STORED_FORMATS.filter((format) => format !== "design"), "slides"],
    {
      error: (iss) =>
        iss.input === "doc" ? DOCS_UNAVAILABLE_MESSAGE : undefined,
    },
  ) as unknown as typeof PublishFormatSchema,
).superRefine(refinePublish(true));
/** @deprecated Retained as an API alias; Docs are available on every plan. */
export const PublishToolInputNeedPaidSchema = PublishToolInputSchema;
export type PublishInput = z.infer<typeof PublishInputSchema>;

export const PublishResultSchema = z.object({
  format: z.literal("design").optional(),
  id: z.string(),
  version: z.number().int(),
  url: z.string().url(),
  /** The artifact's current title after the call (#2015); absent on restore_version. */
  title: z.string().optional(),
  /** Set when the artifact ends up public, declares db and lets viewers write data (#681). */
  warning: z.string().optional(),
});
export type PublishResult = z.infer<typeof PublishResultSchema>;

/**
 * #2610: the agent that published the page's current version, as GET
 * R.artifact shows it to a member. Never sent to a guest or a signed-out
 * visitor; absent for a page a person published or when that agent is gone.
 */
export const PageAgentSchema = z.object({
  /** The roster key (R.artifactAgents), what @mentions use. */
  key: z.string(),
  /** The agent's own name (or role name when published by a role holder). */
  name: z.string(),
  /** The person it acts for, by public name (never an email). */
  for: z.string(),
  /** The caller's own agent. */
  me: z.boolean(),
  /** #5424: true for the built-in hosted @Assistant agent. */
  hosted: z.literal(true).optional(),
  /** #3452: live holder's bus-link face (absent on older servers; false when vacant or unlinked). */
  linked: z.boolean().optional(),
  /** #3452: live holder's product ("Claude Code", "Codex"...); absent when unknown or unlinked. */
  product: z.string().optional(),
  /** #3452: hub kind token when `product` is absent (at most 32 chars), for a letter tile. */
  appKind: z.string().optional(),
  /** #3452: live holder's animal tile, from its bus identity. */
  animal: z
    .object({ id: z.string(), color: z.number().int().min(0) })
    .optional(),
  /** #6108/#6138: personalized assistant avatar when ai.assistant_personalization is on. */
  avatar: AssistantAvatarSchema.optional(),
});
export type PageAgent = z.infer<typeof PageAgentSchema>;

/** A folder reference: id, name and parent only (rule 10: shown only to a caller with a level on it). */
export const FolderSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  parentId: z.string().nullable(),
});
export type FolderSummary = z.infer<typeof FolderSummarySchema>;

/** #4363: a page an artifact is attached to, as its reader may see it. */
export const AttachedParentRefSchema = z.object({
  id: z.string(),
  title: z.string(),
  format: FormatSchema,
  /** ISO time the link was made. */
  attachedAt: z.string(),
});
export type AttachedParentRef = z.infer<typeof AttachedParentRefSchema>;

export const ArtifactSummarySchema = z.object({
  archived: z.boolean().optional(),
  id: z.string(),
  title: z.string().min(1).max(200),
  description: z.string().nullable(),
  format: FormatSchema,
  visibility: VisibilitySchema,
  owner: UserRefSchema,
  currentVersion: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
  lastAgent: AgentRefSchema.nullable(),
  /** #2610: the page's publishing agent, GET R.artifact only and members only. */
  pageAgent: PageAgentSchema.optional(),
  /** #4286: explicitly linked agent override (when artifacts.relink_agent is on), members only. */
  linkedAgent: PageAgentSchema.nullable().optional(),
  thumbnailUrl: z.string().nullable(),
  /**
   * The version the thumbnail depicts (server capture or client upload);
   * null without a thumbnail or for one stored before versions were tracked.
   * thumbnailUrl carries it as `?v=` so a new thumbnail busts caches.
   */
  thumbnailVersion: z.number().int().positive().nullable(),
  access: AccessLevelSchema,
  capabilities: CapabilitiesSchema,
  /** #681: who may change live data. */
  dataWriters: DataWritersSchema,
  /** Deprecated (#681): derived, dataWriters === "viewers". */
  allowAnonymousWrites: z.boolean(),
  /** Hosted M1: the artifact's space. Optional: absent unless spaces are on. */
  space: SpaceRefSchema.optional(),
  /** Hosted M1: what the caller may do (artifactCan). Optional: absent unless spaces are on. */
  can: ArtifactCanSchema.optional(),
  /** The signed-in recipient’s directly assigned page role. */
  shareRole: ShareRoleSchema.optional(),
  /** #682: the Comments setting (on by default). Absent: the server has no comments (older than #1496), so the shell shows none. */
  comments: z.boolean().optional(),
  /** #2080: who may post when comments are on. Absent: older server, read as "everyone". */
  commenters: CommentersSchema.optional(),
  /** #1535: open asks addressed to the caller. Absent reads as 0. */
  asksForYou: z.number().int().min(0).optional(),
  /** #2512: open asks on this page waiting on the caller (their own agent, blocked now): how many and the oldest wait (ISO). Absent when none. */
  waiting: z
    .object({
      count: z.number().int().min(1),
      oldestSince: z.string(),
    })
    .optional(),
  /** #3292 S4: direct share count; only populated when the caller can share this page (never leaked to viewers/editors). */
  shareCount: z.number().int().min(0).optional(),
  /**
   * #3619: who shared this page with the caller, set only for a guest viewer:
   * the person whose share let them in. Absent for everyone else, and for a
   * guest who reaches the page another way (a public link). The guest bar
   * names them ("Shared by {name} · You're a guest").
   */
  sharedBy: z.object({ name: z.string() }).optional(),
  /** #3997: human-readable URL slug (present when artifacts.slug_urls is on). */
  slug: z.string().optional(),
  /** #3997: slugged artifact path `/@<handle>/<slug>` when owner has a handle and artifacts.slug_urls is on. */
  slugUrl: z.string().optional(),
  /** #1499 Slice 2A: the page's live folder (rule 10: only when caller has folder access). */
  folder: FolderSummarySchema.optional(),
  /** #1499 Slice 2A: visible folder breadcrumb from the highest folder the caller can open down to `folder`. */
  folderBreadcrumb: z.array(FolderSummarySchema).optional(),
  /** #1499 Slice 2A: true when the page lives inside a sealed folder (cannot be moved). */
  folderSealed: z.boolean().optional(),
  /** #3846: true when a global memory item is loaded always-on at every session start. */
  alwaysOn: z.boolean().optional(),
  /** #3846: character count of a memory item's rule text (used for always-on display). */
  chars: z.number().int().min(0).optional(),
  /** #4383: true when a memory item has a pending always-on proposal awaiting owner approval. */
  alwaysOnPending: z.boolean().optional(),
  /**
   * #3929: the caller pinned this page (Library pins). Present on list,
   * folder, search and detail reads for a signed-in caller while
   * `library.pins` is on; absent while it is off or for a signed-out caller.
   */
  pinned: z.boolean().optional(),
  /** #3929: when the caller pinned it (ISO), null when not pinned; present exactly when `pinned` is. */
  pinnedAt: z.string().nullable().optional(),
  /**
   * #4363: the page was uploaded as an attachment and is kept out of the
   * Library and folder grids until promoted. Present on detail reads.
   */
  attachmentOnly: z.boolean().optional(),
  /**
   * #4363: the pages this one is attached to that the caller can read (never
   * a parent the caller cannot open). Present with `attachmentOnly`.
   */
  attachedTo: z.array(AttachedParentRefSchema).optional(),
  /**
   * #4263: the owner's importKey for this page (null without one). Shown to
   * the owner only, while `artifacts.react_runtime` is on.
   */
  importKey: z.string().nullable().optional(),
  /**
   * #6162: present ONLY when `docs.unify_markdown` is on and a non-sealed
   * legacy Markdown artifact stays in read-only backup mode because its
   * Markdown entry exceeds 1.5 MB (`"oversized"`) or it includes non-image
   * companion files (`"companion_files"`). Absent while the flag is off.
   */
  markdownReadOnly: z.enum(["oversized", "companion_files"]).optional(),
});
export type ArtifactSummary = z.infer<typeof ArtifactSummarySchema>;

/** #4363: the longest attachment label. */
export const ATTACHMENT_LABEL_MAX = 200;

/**
 * #4363: one attachment of a page (GET R.artifactAttachments). `accessible`
 * false: the caller cannot open the attached page, so only the link's own
 * fields are shown (the page's id, the label the parent's editor gave it,
 * its position and when it was attached), never its title, format or owner.
 */
export const AttachmentItemSchema = z.discriminatedUnion("accessible", [
  z.object({
    artifactId: z.string(),
    label: z.string().nullable(),
    position: z.number().int(),
    attachedAt: z.string(),
    accessible: z.literal(true),
    title: z.string(),
    format: FormatSchema,
    visibility: VisibilitySchema,
    /** Uploaded as an attachment: whoever can read the parent can read it (read-only). */
    attachmentOnly: z.boolean(),
  }),
  z.object({
    artifactId: z.string(),
    label: z.string().nullable(),
    position: z.number().int(),
    attachedAt: z.string(),
    accessible: z.literal(false),
  }),
]);
export type AttachmentItem = z.infer<typeof AttachmentItemSchema>;

/** #4363: GET R.artifactAttachments result, by position then attach time. */
export const AttachmentListSchema = z.object({
  items: z.array(AttachmentItemSchema),
});
export type AttachmentList = z.infer<typeof AttachmentListSchema>;

const attachmentLabel = z.string().trim().min(1).max(ATTACHMENT_LABEL_MAX);

/** #4363: POST R.artifactAttachments body. */
export const AttachArtifactInputSchema = z.strictObject({
  /** The page to attach (the caller must be able to read it). */
  artifactId: IdSchema,
  /** A short name for the link, shown on the parent. */
  label: attachmentLabel.optional(),
});
export type AttachArtifactInput = z.infer<typeof AttachArtifactInputSchema>;

/** #4363: MCP attach_artifact input. */
export const AttachArtifactToolInputSchema = z.strictObject({
  /** The page to attach to (you must be able to edit it). */
  parentId: IdSchema,
  /** The page to attach (you must be able to read it). */
  artifactId: IdSchema,
  label: attachmentLabel.optional(),
});
export type AttachArtifactToolInput = z.infer<
  typeof AttachArtifactToolInputSchema
>;

/** #4363: MCP detach_artifact input. */
export const DetachArtifactToolInputSchema = z.strictObject({
  parentId: IdSchema,
  artifactId: IdSchema,
});
export type DetachArtifactToolInput = z.infer<
  typeof DetachArtifactToolInputSchema
>;

/** #3929: the most pages one person may pin in one folder, or at the Library root. */
export const MAX_PINS_PER_FOLDER = 10;

/** #3929: the 409 pin_limit_reached message. */
export const PIN_LIMIT_MESSAGE =
  "You can pin up to 10 items per folder. Unpin one first to add another.";

/** #4286: PUT R.artifactLinkedAgent body. */
export const RelinkAgentBodySchema = z
  .object({ agentKey: z.string().nullable() })
  .strict();
export type RelinkAgentBody = z.infer<typeof RelinkAgentBodySchema>;

/** #3929: POST / DELETE R.artifactPin result. */
export const ArtifactPinSchema = z.object({
  id: z.string(),
  pinned: z.boolean(),
  /** ISO time of the pin; null when unpinned. */
  pinnedAt: z.string().nullable(),
});
export type ArtifactPin = z.infer<typeof ArtifactPinSchema>;

/** #3929: 409 pin_limit_reached details. `folderId` null is the Library root. */
export const PinLimitDetailsSchema = z.object({
  folderId: z.string().nullable(),
  limit: z.number().int(),
});
export type PinLimitDetails = z.infer<typeof PinLimitDetailsSchema>;

/**
 * #3929: the folder value for the Library root in GET R.artifacts
 * `?pinned=true&folderId=root` (pages in no folder).
 */
export const PINNED_ROOT = "root" as const;

/**
 * #3929: GET R.artifacts `?pinned=true` (404 while `library.pins` is off):
 * the caller's pinned pages they can still read (live, not archived), most
 * recently pinned first. `folderId` narrows to one folder's pins (404 for a
 * folder the caller cannot open) or, with PINNED_ROOT, the Library root's.
 * Any other list filter is a 400 with `?pinned=true`.
 */
export const PinnedListQuerySchema = z
  .object({
    pinned: z.literal("true"),
    folderId: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export type PinnedListQuery = z.infer<typeof PinnedListQuerySchema>;

/**
 * PATCH R.artifact / set_visibility result. `warning`: set when the result is
 * public, declares db and has dataWriters "viewers" (#681); the change still
 * applies.
 */
export const ArtifactPatchResultSchema = ArtifactSummarySchema.extend({
  warning: z.string().optional(),
});
export type ArtifactPatchResult = z.infer<typeof ArtifactPatchResultSchema>;

/**
 * How the room saved a doc version (#1100): `auto` (a pause, 30 minutes, the
 * last editor leaving), `named` (Save version), `before_agent` (people's
 * edits saved before an agent edited; `by` is that agent) or `restore`.
 * `by`: an agent ref when an agent, else the person's user ref.
 */
export const DocSaveSchema = z.object({
  kind: z.enum(["auto", "named", "before_agent", "restore"]),
  by: z.union([AgentRefSchema, UserRefSchema]).optional(),
});
export type DocSave = z.infer<typeof DocSaveSchema>;

/** The body of POST R.docSaveVersion (#2496). No name: the server names it "Version {n}". */
export const DocSaveVersionBodySchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
});
export type DocSaveVersionBody = z.infer<typeof DocSaveVersionBodySchema>;

/** What R.docSaveVersion and R.docRestore answer. */
export const DocVersionResultSchema = z.object({
  /** The version the call saved (the restore's "Restored v{n}" version). */
  version: z.number().int(),
});
export type DocVersionResult = z.infer<typeof DocVersionResultSchema>;

export const VersionInfoSchema = z.object({
  version: z.number().int(),
  message: z.string().nullable(),
  agent: AgentRefSchema.extend({
    /** Publisher's own short machine name, captured at publish time (#4647). */
    machine: z.string().optional(),
  }).nullable(),
  createdBy: UserRefSchema,
  createdAt: z.string(),
  entry: z.string(),
  files: z.array(FileEntrySchema),
  language: z.string().nullable(),
  textIndexed: z.boolean(),
  /** This version's format (old versions keep theirs after a later publish). */
  format: FormatSchema,
  /**
   * SHA-256 (hex) of the entry file's bytes, or null when the version has no
   * recorded digest (an uploaded entry, or a version from before digests).
   * Pins carry the hash the server stamped from the same bytes (#1490).
   */
  contentHash: z.string().nullable(),
  /** Docs only: how the room saved this version. Absent for other artifacts. */
  docSave: DocSaveSchema.optional(),
});
export type VersionInfo = z.infer<typeof VersionInfoSchema>;

/**
 * A connection, as `versions.agent_via` records it: `g:<grantId>` (an OAuth
 * grant), `t:<tokenId>` (a personal access token), or `m:<machineId>` (a bus
 * machine token). Ids are 16 characters today (the OAuth provider's
 * [A-Za-z0-9_-], newId's base58).
 */
export const AgentViaSchema = z.string().regex(/^[gtm]:[A-Za-z0-9_-]{1,64}$/);

/** #3292 S4: Library "Who can see" filter chips (disjoint partition of visible pages). */
export const AudienceFilterSchema = z.enum([
  "only_me",
  "shared",
  "team",
  "public",
]);
export type AudienceFilter = z.infer<typeof AudienceFilterSchema>;

export const MAX_FILTER_OWNERS = 16;
/** Stable IDs in a URL filter. Each owner ID is 16 characters. */
export const OwnerIdsSchema = z
  .string()
  .max(MAX_FILTER_OWNERS * 17 - 1)
  .refine(
    (value) => value.split(",").every(isId),
    "Expected comma-separated owner IDs",
  );
export const OwnerCandidatesSchema = z.object({
  items: z.array(
    z.object({ id: IdSchema, name: z.string(), handle: z.string().nullable() }),
  ),
});
export const OwnerCandidateQuerySchema = z.strictObject({
  q: z.string().trim().max(40).optional(),
  owners: OwnerIdsSchema.optional(),
});
/** Allowlisted Library sort order for GET /api/v1/artifacts (#4163). */
export const ListSortSchema = z.enum(["updated", "created", "title"]);
export type ListSort = z.infer<typeof ListSortSchema>;

/**
 * #4339: `asks=for_me` keeps only pages with at least one open, unanswered ask
 * addressed to the caller (the #1623 asks index, same as filter=needs_answer).
 * Accepted on the Library list, a folder's children and search (REST only).
 */
export const AsksFilterSchema = z.enum(["for_me"]);
export type AsksFilter = z.infer<typeof AsksFilterSchema>;

/**
 * GET R.artifacts. scope "mine" = the caller's personal space; "space" = one
 * space (needs spaceId, 400 without); "spaces" = every shared space the
 * caller has a role in. spaceId narrows any scope; another user's personal
 * space is 400 space_personal.
 */
const listQueryObject = <F extends typeof FormatSchema, L extends z.ZodTypeAny>(
  format: F,
  limit: L,
) =>
  z.object({
    scope: z
      .enum(["mine", "shared", "team", "all", "space", "spaces"])
      .default("all"),
    /** Narrows any scope to one space. With scope "mine", only the caller's personal space (else 400, path spaceId). */
    spaceId: z.string().optional(),
    /**
     * #1499: list one folder's direct children, folders then pages. The
     * folder level decides access (404 for a folder the caller cannot open).
     */
    folderId: z.string().optional(),
    format: format.optional(),
    visibility: VisibilitySchema.optional(),
    /** #3292 S4: "Who can see" audience filter chip. */
    audience: AudienceFilterSchema.optional(),
    /** An owner's email, or the literal "me" for the caller. */
    owner: z.string().optional(),
    owners: OwnerIdsSchema.optional(),
    updatedBefore: z.string().optional(),
    madeByAgent: z.union([z.boolean(), z.stringbool()]).optional(),
    agent: z.string().optional(),
    q: z.string().optional(),
    updatedSince: z.string().optional(),
    cursor: z.string().optional(),
    limit,
    archived: z.union([z.boolean(), z.stringbool()]).optional(),
    includeDeleted: z.union([z.boolean(), z.stringbool()]).default(false),
    /** #1535: needs_answer = open asks addressed to the caller. */
    filter: z.enum(["needs_answer"]).optional(),
    /** #4163: server-side paginated ordering (default "updated"). */
    sort: ListSortSchema.optional(),
    /**
     * #4363: also list pages uploaded as attachments (hidden by default).
     */
    includeAttachments: z.union([z.boolean(), z.stringbool()]).optional(),
  });
const listAgentVia = {
  /**
   * Artifacts with any version from this connection (AgentViaSchema). Only
   * the caller's own grant or token matches; any other is an empty page.
   */
  agentVia: AgentViaSchema.optional(),
};
const spaceScopeNeedsId: [
  (q: { scope: string; spaceId?: string }) => boolean,
  { message: string; path: string[] },
] = [
  (q) => q.scope !== "space" || q.spaceId !== undefined,
  { message: 'scope "space" requires spaceId', path: ["spaceId"] },
];
const listQuery = <F extends typeof FormatSchema, L extends z.ZodTypeAny>(
  format: F,
  limit: L,
) =>
  listQueryObject(format, limit)
    .extend(listAgentVia)
    .refine(...spaceScopeNeedsId);
/** The REST list also takes `asks` (#4339); the MCP tool keeps `filter`. */
const restListQuery = <F extends typeof FormatSchema, L extends z.ZodTypeAny>(
  format: F,
  limit: L,
) =>
  listQueryObject(format, limit)
    // Keep agentVia last in the published schema key order.
    .extend({
      asks: AsksFilterSchema.optional(),
      /**
       * #4372: only pages in no folder (the Library root). Ignored with
       * `folderId`. REST only: the MCP tool keeps its cross-folder list.
       */
      unfiled: z.union([z.boolean(), z.stringbool()]).optional(),
      ...listAgentVia,
    })
    .refine(...spaceScopeNeedsId);
const restListLimit = z.coerce.number().int().min(1).max(100).default(25);
const mcpListLimit = z.coerce.number().int().min(1).max(100).optional();
const noDocFormat = z.enum([
  ...STORED_FORMATS,
  "slides",
]) as unknown as typeof FormatSchema;

export const ListQuerySchema = restListQuery(FormatSchema, restListLimit);
/** ListQuerySchema without the doc format filter, while docs are unavailable (#2140). */
export const ListQueryNoDocSchema = restListQuery(noDocFormat, restListLimit);
/** MCP list_artifacts input: leaves `limit` optional so omitted defaults stay under 10 KiB (#3473). */
export const McpListQuerySchema = listQuery(FormatSchema, mcpListLimit);
/** McpListQuerySchema without the doc format filter, while docs are unavailable. */
export const McpListQueryNoDocSchema = listQuery(noDocFormat, mcpListLimit);

export type ListQuery = z.infer<typeof ListQuerySchema>;
export type ListQueryInput = z.input<typeof ListQuerySchema>;

export type Page<T> = { items: T[]; nextCursor: string | null };
export const PageSchema = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

/**
 * One R.trash row: a deleted artifact the caller may restore (POST
 * R.restoreDeleted) until purgeAt (deletedAt + LIMITS.softDeleteDays).
 * `space` is where it lives: the caller's personal space reads
 * { id: personalSpaceId, name: "Personal", personal: true }.
 */
export const TrashItemSchema = ArtifactSummarySchema.extend({
  deletedAt: z.string(),
  purgeAt: z.string(),
  space: z.object({
    id: z.string(),
    name: z.string(),
    personal: z.boolean(),
  }),
});
export type TrashItem = z.infer<typeof TrashItemSchema>;

/** #1499: a trashed folder shown as a single row in Trash with Restore. */
export const TrashFolderSchema = z.object({
  id: z.string(),
  name: z.string(),
  spaceId: z.string(),
  parentId: z.string().nullable(),
  deletedAt: z.string(),
  purgeAt: z.string(),
  space: z.object({
    id: z.string(),
    name: z.string(),
    personal: z.boolean(),
  }),
});
export type TrashFolder = z.infer<typeof TrashFolderSchema>;

/** GET R.trash query: newest deletedAt first; limit 1 to 100 (default 25). */
export const TrashQuerySchema = z.object({
  spaceId: z.string().optional(),
  cursor: z.string().optional(),
  folderCursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type TrashQuery = z.infer<typeof TrashQuerySchema>;

export const SearchHitSchema = ArtifactSummarySchema.extend({
  snippet: z.string(),
  /**
   * #5705: how a hit was found, on results that fused both lists. Absent on
   * keyword-only results, so those keep the shape older clients know.
   */
  matchKind: z.enum(["keyword", "semantic", "hybrid"]).optional(),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const ShareSchema = z.object({
  /** #1500: no destination information until the recipient accepts. */
  delivery: z
    .discriminatedUnion("state", [
      z.object({ state: z.literal("sent") }),
      z.object({ state: z.literal("waiting") }),
      z.object({ state: z.literal("accepted"), origin: z.string() }),
    ])
    .optional(),
  email: z.string().email(),
  /** As stored: a guest's row keeps it, but they can only view (see `guest`). */
  role: ShareRoleSchema,
  createdAt: z.string(),
  /** A guest, or an address that becomes one at first sign-in. Absent otherwise, and from older servers. */
  guest: z.boolean().optional(),
  /** GET R.shares: the recipient can only view, whatever role says (a guest, or a member who can only view). Never why. Absent with no user row, or when they can do what role says. */
  viewOnly: z.boolean().optional(),
  /** #2577: the user id when the address belongs to an existing team member (never an outsider or guest); null otherwise. Absent from older servers. */
  memberId: z.string().nullable().optional(),
  /** #4281: display name when the address belongs to a known user. Absent from older servers. */
  name: z.string().nullable().optional(),
  /** #4281: @handle when the address belongs to a known user with a handle set. Absent from older servers. */
  handle: z.string().nullable().optional(),
});
export type Share = z.infer<typeof ShareSchema>;

/**
 * #1499: one grant a page inherits from a live folder above it: one entry per
 * (address, source folder) row, never merged with a direct share or another
 * folder's row. Read-only: the share panel's role selector and Remove act on
 * direct rows (GET R.shares) only. `from` names the source folder only when
 * the viewer can open that folder (rule 10); otherwise it is absent and the
 * panel says "Inherited access" and nothing about where it comes from.
 */
export const InheritedShareSchema = z.object({
  email: z.string().email(),
  role: ShareRoleSchema,
  createdAt: z.string(),
  from: z.object({ id: z.string(), name: z.string() }).optional(),
  /** #4281: display name when the address belongs to a known user. Absent from older servers. */
  name: z.string().nullable().optional(),
  /** #4281: @handle when the address belongs to a known user with a handle set. Absent from older servers. */
  handle: z.string().nullable().optional(),
});
export type InheritedShare = z.infer<typeof InheritedShareSchema>;

/**
 * #1499: one folder as an API response carries it. `kind` is "sealed" only
 * for the Memory folders the server makes (never an input). `deletedAt` is
 * set for a folder in the trash.
 */
export const FolderSchema = z.object({
  id: z.string(),
  /** Absent for a caller who reaches the folder only through a share row (rule 10: the space stays private). */
  spaceId: z.string().optional(),
  /** Null at the top of a space, and for the highest folder a row-only caller can open. */
  parentId: z.string().nullable(),
  name: z.string(),
  kind: z.enum(["normal", "sealed"]),
  depth: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});
export type Folder = z.infer<typeof FolderSchema>;

/** Explicit folder action permissions computed from server authority rules. */
export const FolderCanSchema = z.object({
  rename: z.boolean(),
  move: z.boolean(),
  share: z.boolean(),
  trash: z.boolean(),
  createFolder: z.boolean(),
  createPage: z.boolean(),
});
export type FolderCan = z.infer<typeof FolderCanSchema>;

/** #3846: per-scope capacity stats for a sealed Memory folder or project subfolder. */
export const MemoryScopeStatsSchema = z.object({
  itemCount: z.number().int().min(0),
  itemLimit: z.number().int().min(1),
  bytes: z.number().int().min(0),
  bytesLimit: z.number().int().min(1),
  projectKey: z.string().optional(),
  /** #4446: Always-on proposals waiting on the owner in this project, so the rail count needs no extra query. */
  alwaysOnPendingCount: z.number().int().min(0).optional(),
});
export type MemoryScopeStats = z.infer<typeof MemoryScopeStatsSchema>;

/** #3846: per-item memory metadata (always-on state & char count). */
export const MemoryItemMetaSchema = z.object({
  alwaysOn: z.boolean().optional(),
  chars: z.number().int().min(0).optional(),
  bytes: z.number().int().min(0).optional(),
  /** #4383: true when a pending always-on proposal Ask card exists. */
  alwaysOnPending: z.boolean().optional(),
  /** #4383: the Ask card artifact ID for direct linking to the pending proposal. */
  pendingAskArtifactId: z.string().optional(),
  /** #4383: the Ask card thread ID for direct linking to the pending proposal. */
  pendingAskThreadId: z.string().optional(),
});
export type MemoryItemMeta = z.infer<typeof MemoryItemMetaSchema>;

/** #3846: sealed Memory folder metadata (always-on char meter, scope caps, project keys). */
export const FolderMemoryMetaSchema = z.object({
  scope: z.enum(["global", "project"]),
  alwaysOnCount: z.number().int().min(0),
  /**
   * #4446: the Always-on text a session loads that includes this folder's own
   * rules: this scope's chars plus `alwaysOnOtherChars` (one budget per session).
   */
  alwaysOnChars: z.number().int().min(0),
  /** #4446: the other scope's chars that load beside this one (Global: the largest project; a project: Global). */
  alwaysOnOtherChars: z.number().int().min(0).optional(),
  alwaysOnLimit: z.number().int().min(1),
  itemCount: z.number().int().min(0),
  itemLimit: z.number().int().min(1),
  bytes: z.number().int().min(0),
  bytesLimit: z.number().int().min(1),
  projectKey: z.string().optional(),
  subfolders: z.record(z.string(), MemoryScopeStatsSchema).optional(),
  items: z.record(z.string(), MemoryItemMetaSchema).optional(),
});
export type FolderMemoryMeta = z.infer<typeof FolderMemoryMetaSchema>;

/** GET R.folder(id): the folder, the caller's level on it and the breadcrumb they may see. */
export const FolderDetailSchema = FolderSchema.extend({
  /** The caller's level on the folder (rule 9). */
  access: z.enum(["viewer", "editor", "manager", "owner"]),
  /** From the highest folder the caller can open, down to this one. */
  breadcrumb: z.array(FolderSummarySchema),
  /** Explicit action permissions computed from server authority rules. */
  can: FolderCanSchema.optional(),
  /** #3846: present on sealed Memory folders. */
  memory: FolderMemoryMetaSchema.optional(),
});
export type FolderDetail = z.infer<typeof FolderDetailSchema>;

/** POST R.folders: make a folder in My Artifacts or a shared space. */
export const MakeFolderInputSchema = z.strictObject({
  name: z.string(),
  /** The folder it goes in; omit for the top of the space. */
  parentId: z.string().optional(),
  /** The space for a top-level folder; defaults to the caller's own My Artifacts. */
  spaceId: z.string().optional(),
});
export type MakeFolderInput = z.infer<typeof MakeFolderInputSchema>;

/** PATCH R.folder(id). */
export const RenameFolderInputSchema = z.strictObject({ name: z.string() });
export type RenameFolderInput = z.infer<typeof RenameFolderInputSchema>;

/** GET R.folderChildren(id) and GET R.folders query. */
const folderPageQuery = z.strictObject({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
/**
 * GET R.folderChildren query. #4382: full Library operator parity inside every
 * folder view — format, audience, agent, sort and asks are the same filters
 * the Library root accepts, scoped to the folder's direct children.
 */
export const FolderChildrenQuerySchema = folderPageQuery.extend({
  format: FormatSchema.optional(),
  audience: AudienceFilterSchema.optional(),
  agent: z.string().optional(),
  sort: ListSortSchema.optional(),
  asks: AsksFilterSchema.optional(),
});
export type FolderChildrenQuery = z.infer<typeof FolderChildrenQuerySchema>;

/** GET R.folders query: the top-level folders of a space. */
export const TopFoldersQuerySchema = folderPageQuery.extend({
  spaceId: z.string().optional(),
});
export type TopFoldersQuery = z.infer<typeof TopFoldersQuerySchema>;

/**
 * A folder's direct children, folders first and then pages, `limit` entries
 * a page (folders count toward it). Pass `nextCursor` back for the rest.
 */
export const FolderChildrenSchema = z.object({
  folders: z.array(FolderSchema),
  items: z.array(ArtifactSummarySchema),
  nextCursor: z.string().nullable(),
});
export type FolderChildren = z.infer<typeof FolderChildrenSchema>;

/** GET R.shares?inherited=1: every inherited path, a page of them at a time. */
export const InheritedSharesSchema = z.object({
  inherited: z.array(InheritedShareSchema),
  /** Pass as ?cursor= for the next page; null on the last. */
  nextCursor: z.string().nullable(),
});
export type InheritedShares = z.infer<typeof InheritedSharesSchema>;

/** PUT R.folderShares(id): share a folder or change a share row's role (#1499). */
export const FolderShareInputSchema = z.strictObject({
  email: z.string().email(),
  /** Absent: Editor. */
  role: ShareRoleSchema.optional(),
  /** Required to commit a widening write (returned by a preview call without it). */
  confirmToken: z.string().min(1).optional(),
  /** Optional on narrowing writes to inspect counts before committing. */
  preview: z.boolean().optional(),
});
export type FolderShareInput = z.infer<typeof FolderShareInputSchema>;

/** POST R.moveFolder(id): move a folder within its space (#1499). */
export const MoveFolderInputSchema = z.strictObject({
  /** Destination parent folder in the same space, or null for the top of the space. */
  parentId: z.string().nullable(),
  /** Required to commit (returned by a preview call without it). */
  confirmToken: z.string().min(1).optional(),
});
export type MoveFolderInput = z.infer<typeof MoveFolderInputSchema>;

/** POST R.moveArtifactFolder(id): move a page into or out of a folder within its space (#1499). */
export const MoveArtifactFolderInputSchema = z.strictObject({
  /** Destination folder in the same space, or null for the top of the space. */
  folderId: z.string().nullable(),
  /** Required to commit (returned by a preview call without it). */
  confirmToken: z.string().min(1).optional(),
});
export type MoveArtifactFolderInput = z.infer<
  typeof MoveArtifactFolderInputSchema
>;

/** POST R.memoryAlwaysOn(id): the row menu's Always-on toggle (#4478). */
export const MemoryAlwaysOnToggleInputSchema = z.strictObject({
  alwaysOn: z.boolean(),
});
export type MemoryAlwaysOnToggleInput = z.infer<
  typeof MemoryAlwaysOnToggleInputSchema
>;

/** POST R.suggestFolder: smart non-sealed folder suggestions for publishing/filing (#1499 Slice 2A). */
export const SuggestFolderInputSchema = z.strictObject({
  title: z.string().max(200).optional(),
  description: z.string().max(1000).optional(),
  format: FormatSchema.optional(),
  spaceId: z.string().optional(),
  limit: z.number().int().min(1).max(10).optional(),
});
export type SuggestFolderInput = z.infer<typeof SuggestFolderInputSchema>;

export const FolderSuggestionSchema = z.object({
  folder: FolderSummarySchema,
  /** Full path from space root, e.g. "Engineering / RFCs". */
  path: z.string(),
  /** Match score in [0, 1]. */
  score: z.number().min(0).max(1),
  /** Short human-readable match reason. */
  reason: z.string(),
});
export type FolderSuggestion = z.infer<typeof FolderSuggestionSchema>;

export const SuggestFolderResultSchema = z.object({
  suggestions: z.array(FolderSuggestionSchema),
  /** Contextual suggested name for "+ New folder" when filing an unfiled artifact. */
  suggestedNewName: z.string().nullable(),
});
export type SuggestFolderResult = z.infer<typeof SuggestFolderResultSchema>;

/** Matches the canonical WireNamespaceSchema in @oa/bus-protocol. */
export const ProjectNamespaceSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9._~/-]+$/);

/** PUT R.folderProjectLinks: link or relink a namespace to one of the caller's folders (#4591). */
export const FolderProjectLinkInputSchema = z.strictObject({
  namespace: ProjectNamespaceSchema,
  folderId: z.string(),
});
export type FolderProjectLinkInput = z.infer<
  typeof FolderProjectLinkInputSchema
>;

/** POST R.folderProjectBackfill (#4591). */
export const FolderProjectBackfillInputSchema = z.strictObject({
  /** Pin the preview destination across concurrent relinks. */
  folderId: z.string().optional(),
  namespace: ProjectNamespaceSchema,
});
export type FolderProjectBackfillInput = z.infer<
  typeof FolderProjectBackfillInputSchema
>;

/** One link: a namespace files into a folder (#4591). `unfiledCount`: the owner's unfiled pages from that namespace. */
export const FolderProjectLinkSchema = z.object({
  /** GET includes ancestor names, root first, so equal leaf names stay distinct. */
  folderParents: z.array(z.string()).optional(),
  namespace: z.string(),
  folderId: z.string(),
  folderName: z.string(),
  /** True while the folder is in the trash: new pages then fall back to Unfiled. */
  folderTrashed: z.boolean(),
  createdAt: z.string(),
  unfiledCount: z.number().int().min(0),
});
export type FolderProjectLink = z.infer<typeof FolderProjectLinkSchema>;

export const FolderProjectLinksSchema = z.object({
  items: z.array(FolderProjectLinkSchema),
  unfiledCounts: z.record(z.string(), z.number().int().min(0)),
});
export type FolderProjectLinks = z.infer<typeof FolderProjectLinksSchema>;

export const FolderProjectBackfillResultSchema = z.object({
  moved: z.number().int().min(0),
  /** Unfiled pages from the namespace still left (the move is bounded per call). */
  remaining: z.number().int().min(0),
});
export type FolderProjectBackfillResult = z.infer<
  typeof FolderProjectBackfillResultSchema
>;

/** POST R.mergeFolder(id): merge source folder into target folder in the same space (#1499 Slice 2A). */
export const MergeFolderInputSchema = z.strictObject({
  /** Destination normal folder in the same space. */
  targetFolderId: z.string().min(1),
  /** Required to commit (returned by a preview call without it). */
  confirmToken: z.string().min(1).optional(),
});
export type MergeFolderInput = z.infer<typeof MergeFolderInputSchema>;

export const MergeFolderResultSchema = z.object({
  targetFolder: FolderSchema,
  mergedFolderId: z.string(),
  movedArtifacts: z.number().int().nonnegative(),
  movedSubfolders: z.number().int().nonnegative(),
  /** Bounded signed undo token (null if the merge exceeded the undo snapshot item cap). */
  undoToken: z.string().nullable(),
  /** ISO expiry of undoToken (null when undoToken is null). */
  undoExpiresAt: z.string().nullable(),
});
export type MergeFolderResult = z.infer<typeof MergeFolderResultSchema>;

/** POST R.undoMergeFolder: undo a recent folder merge (#1499 Slice 2A). */
export const UndoMergeFolderInputSchema = z.strictObject({
  undoToken: z.string().min(1).max(16_384),
});
export type UndoMergeFolderInput = z.infer<typeof UndoMergeFolderInputSchema>;

export const UndoMergeFolderResultSchema = z.object({
  restoredFolder: FolderSchema,
  restoredArtifacts: z.number().int().nonnegative(),
  restoredSubfolders: z.number().int().nonnegative(),
});
export type UndoMergeFolderResult = z.infer<typeof UndoMergeFolderResultSchema>;

export const AccessChangeRoleCountSchema = z.object({
  role: ShareRoleSchema,
  people: z.number().int().nonnegative(),
  pages: z.number().int().nonnegative(),
  folders: z.number().int().nonnegative(),
});
export type AccessChangeRoleCount = z.infer<typeof AccessChangeRoleCountSchema>;

export const AccessChangeRoleShiftSchema = z.object({
  from: ShareRoleSchema,
  to: ShareRoleSchema,
  people: z.number().int().nonnegative(),
  pages: z.number().int().nonnegative(),
  folders: z.number().int().nonnegative(),
});
export type AccessChangeRoleShift = z.infer<typeof AccessChangeRoleShiftSchema>;

/**
 * Preview of a widening folder share, role change or move (#1499,
 * docs/design/share-row.md "Previews and confirmation"). Counts only — never
 * names or addresses.
 */
export const AccessChangePreviewSchema = z.object({
  preview: z.literal(true),
  /** Signed token bound to the operation and stored effect; null on an optional narrowing preview. */
  confirmToken: z.string().nullable(),
  /** ISO expiry of confirmToken (10 minutes from preview); null when confirmToken is null. */
  expiresAt: z.string().nullable(),
  gains: z.array(AccessChangeRoleCountSchema),
  losses: z.object({
    people: z.number().int().nonnegative(),
    pages: z.number().int().nonnegative(),
    folders: z.number().int().nonnegative(),
  }),
  roleChanges: z.array(AccessChangeRoleShiftSchema),
  trashedOpens: z.object({
    people: z.number().int().nonnegative(),
    pages: z.number().int().nonnegative(),
    folders: z.number().int().nonnegative(),
  }),
  publicLinksLost: z.object({
    lost: z.boolean(),
    pages: z.number().int().nonnegative(),
  }),
  /**
   * #4201: Comment-read access gained or lost without a displayed role shift
   * (e.g. a capped guest/restricted viewer moving between Viewer and Editor grants).
   */
  commentReadChanges: z
    .object({
      gained: z.object({
        people: z.number().int().nonnegative(),
        pages: z.number().int().nonnegative(),
      }),
      lost: z.object({
        people: z.number().int().nonnegative(),
        pages: z.number().int().nonnegative(),
      }),
    })
    .optional(),
  /** True when sharing reactivates a lapsed guest. */
  guestReactivated: z.boolean().optional(),
  /** True on an optional narrowing preview when the subtree exceeds the widening bound. */
  overBound: z.boolean().optional(),
});
export type AccessChangePreview = z.infer<typeof AccessChangePreviewSchema>;

/**
 * One way an address can log in here (#2520).
 * - google: Google works now (Gmail, or an address in the login domains);
 * - google_workspace: works if the address is a Google Workspace account on
 *   its own domain;
 * - google_after_code: a personal Google account works after a one-time
 *   code to the address, first login only;
 * - email_code: an email code alone;
 * - access: Cloudflare Access admits them (an Access install lets in an
 *   active row, or a share's address as a guest; who passes the Access
 *   policy is the operator's call) (#4256).
 */
export const LoginWaySchema = z.enum([
  "google",
  "google_workspace",
  "google_after_code",
  "email_code",
  "access",
]);
export type LoginWay = z.infer<typeof LoginWaySchema>;

/** The ways in for one address (GET R.memberReach, MemberInviteResult.reach). */
export const InviteReachSchema = z.object({
  /** [] = this address can't log in here. */
  ways: z.array(LoginWaySchema),
  /** The address belongs to a removed person (ISO date); inviting restores them. */
  removed: z.object({ at: z.string() }).optional(),
});
export type InviteReach = z.infer<typeof InviteReachSchema>;

/**
 * ShareResult.recipient: present only when the recipient can't sign in on
 * this install yet (the share still applies). needs_invite: in a verified
 * domain on an invite-only install, so an admin must invite them as a
 * member; outside_domains: outside the verified domains and no guest
 * sign-in is offered (see InviteUnreachableReasonSchema); workspace_only:
 * only a Google Workspace account at that address can sign in (#2590);
 * no_sign_in_method: nothing offered admits them, including a removed or
 * suspended person (#3620), whose row a sign-in refuses. For those, `status`
 * says which, so the panel can say an admin restores them (Settings,
 * Members). A separate optional field, not new `reason` values: an open
 * tab's older dashboard parses this enum, and must keep accepting it.
 */
export const ShareRecipientSchema = z.object({
  canSignIn: z.literal(false),
  reason: z.enum([
    "needs_invite",
    "outside_domains",
    "no_sign_in_method",
    "workspace_only",
  ]),
  /** With no_sign_in_method: the address is a removed or suspended person. */
  status: z.enum(["removed", "suspended"]).optional(),
});
export type ShareRecipient = z.infer<typeof ShareRecipientSchema>;

/** PUT shares response. */
export const ShareResultSchema = ShareSchema.extend({
  /** True if a notification email went to a non-member (best effort). */
  emailed: z.boolean(),
  /**
   * Why no email went out when a limit refused it (the share is saved
   * either way, #2590): member_limit (this member's outside addresses for
   * the day), instance_limit (the instance's daily outside emails, lower in
   * a trial), limit (the existing per-recipient, per-share or sending cap),
   * skipped (no email to an outside address, for any reason that isn't a cap:
   * the recipient opted out, a failed or timed-out send, or an outage; the
   * sharer is not told which, so an opt-out can't be told from the rest, and
   * the page says to copy the link; the real reason is logged), sender_paused (this member's outside share emails are paused
   * after bounces or a complaint: see pausedUntil; never which recipient).
   */
  notEmailed: z
    .enum([
      "member_limit",
      "instance_limit",
      "limit",
      "skipped",
      "sender_paused",
    ])
    .optional(),
  /** With notEmailed sender_paused: when the pause ends (ISO). */
  pausedUntil: z.string().optional(),
  /** With notEmailed member_limit or instance_limit: the daily number that was hit (20, 100, or the trial figure). */
  limit: z.number().int().positive().optional(),
  /** Absent when the recipient can sign in; see ShareRecipientSchema. */
  recipient: ShareRecipientSchema.optional(),
  /**
   * The sign-in methods that admit the recipient, in SIGN_IN_METHOD_ORDER;
   * [] when they can't sign in. The same list the share email names, so UI
   * copy and the email agree. Sent by direct-sign-in and Access installs.
   */
  signInMethods: z.array(SignInProviderIdSchema).optional(),
  /** The ways in for the recipient, [] when nothing admits them (#2590). */
  reach: InviteReachSchema.optional(),
});
export type ShareResult = z.infer<typeof ShareResultSchema>;

export const ArtifactPatchSchema = z
  .strictObject({
    archived: z.boolean(),
    title: z.string().trim().min(1).max(200),
    description: z.string().max(2000),
    visibility: VisibilitySchema,
    capabilities: CapabilitiesPatchSchema,
    /** #681: wins over allowAnonymousWrites. */
    dataWriters: DataWritersSchema,
    /** Deprecated (#681): see resolveDataWriters. */
    allowAnonymousWrites: z.boolean(),
    /** #682, #2080: owner and managers; a boolean, or "everyone" | "signed-in" | "off". */
    comments: CommentsSettingSchema,
    /**
     * #4296: the readable link's slug (`/@<handle>/<slug>`), owners and
     * editors, with artifacts.slug_urls on. The old slug 308-redirects.
     */
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .max(SLUG_MAX_LENGTH)
      .refine(isValidSlug, {
        message:
          "Use lowercase letters, numbers and single hyphens (up to 64 characters).",
      }),
    /**
     * #4363: `false` promotes a page uploaded as an attachment into the
     * Library and folder grids (editors and up).
     * Only `false`: a Library page is never
     * hidden this way.
     */
    attachmentOnly: z.literal(false),
  })
  .partial();
export type ArtifactPatch = z.infer<typeof ArtifactPatchSchema>;

/** #3997, #4296: GET R.resolveSlug(handle, slug). `redirect` is true when the asked-for handle or slug is an old one. */
export const ResolveSlugResultSchema = z.object({
  id: z.string(),
  handle: z.string(),
  slug: z.string(),
  canonicalPath: z.string(),
  slugPath: z.string(),
  redirect: z.boolean(),
});
export type ResolveSlugResult = z.infer<typeof ResolveSlugResultSchema>;

/** #3461: POST R.copyArtifact(id) input (Google Docs "Make a copy"). */
export const CopyArtifactInputSchema = z.strictObject({
  /** Copy title; defaults to `Copy of <title>` (truncated to 200 chars). */
  title: z.string().trim().min(1).max(200).optional(),
  /** Target space id; defaults to the caller's personal space. */
  spaceId: z.string().optional(),
  /** #1499: the folder to put the copy in (it fixes the space). */
  folderId: z.string().optional(),
  /** Source version to copy as v1; defaults to the source's currentVersion. */
  version: z.number().int().min(1).optional(),
  /** Copy open and resolved comment threads (authors kept, fresh history). Default false. */
  copyComments: z.boolean().optional(),
  /** Copy shares (and visibility) from the original; requires share permission on the original. Default false. */
  copyShares: z.boolean().optional(),
});
export type CopyArtifactInput = z.infer<typeof CopyArtifactInputSchema>;

/** #3461: default title for a copy (`Copy of <title>`, max 200 chars). */
export function defaultCopyTitle(title: string): string {
  const full = `Copy of ${title.trim()}`;
  return full.length <= 200 ? full : full.slice(0, 200).trimEnd();
}

/** #2632: one person's setup on GET R.members (owners and admins only; never a guest). */
export const MemberSetupSchema = z.object({
  /** `set` is sticky (their `completed`); `invited` was added and never signed in. */
  state: z.enum(["set", "partial", "invited"]),
  /** Of `total`. */
  done: z.number().int().min(0).max(6),
  /** #2890, #2953: 3 to 6 (no bus: 3, or 4 with the comment step; bus: 5, or 6). Absent on older servers: 5. */
  total: z.number().int().min(3).max(6).optional(),
  /** The first step not done. */
  stalled: z
    .enum(["agent", "named", "artifact", "comment", "mention", "ask"])
    .optional(),
  /** When the one reminder went out (ISO). */
  remindedAt: z.string().optional(),
});
export type MemberSetup = z.infer<typeof MemberSetupSchema>;

export const MemberSchema = z.object({
  /** On the hosted billing contact in the Members list. */
  billingContact: z.literal(true).optional(),
  id: z.string(),
  /** A stored value, never input: `removed+<id>@invalid` after a directory deletion or an erase (R.memberErase). */
  email: z.string(),
  name: z.string().nullable(),
  role: RoleSchema,
  lastSeenAt: z.string().nullable(),
  /** Hosted M1; absent means active. `GET R.members?status=` filters (default active). */
  status: MemberStatusSchema.optional(),
  /** Hosted M1: linked sign-in identities (admins may reset "google"). */
  identities: z.array(IdentityProviderSchema).optional(),
  /** Hosted M1: the member's restriction (manual flag and/or restricted groups); null when unrestricted. */
  restriction: RestrictionSchema.nullable().optional(),
  /** GET R.members: a guest with live artifacts in their personal space, for Transfer. Absent otherwise. */
  personalArtifacts: z.boolean().optional(),
  /**
   * GET R.members: a suspended or removed member with any artifact in their
   * personal space, trash included (what R.memberTransfer counts), so a client
   * asks for a transfer summary only for them. Absent otherwise.
   */
  transferable: z.boolean().optional(),
  /**
   * GET R.members (#1146): true when removing this person can be undone by
   * directory sync, which would bring their address back as a new, empty
   * account (Google sync on and a Workspace connected, no Google link, an
   * address in the sign-in domains). Absent otherwise. Removal still works.
   */
  directoryManaged: z.boolean().optional(),
  /** GET R.members, owners and admins only, on every row but a guest's: that person's setup (#2632). */
  setup: MemberSetupSchema.optional(),
  /** The person's @-mention handle (#3375), or null when not yet set. Optional: older servers omit it. */
  handle: z.string().nullable().optional(),
});
export type Member = z.infer<typeof MemberSchema>;

/** The roles an invite may name (#2520: a guest invite too). */
export const MemberRoleInputSchema = RoleSchema.exclude(["owner"]);
/** Roles available for a member role change. Only an owner may grant ownership. */
export const MemberPatchRoleSchema = RoleSchema.exclude(["guest"]);

/**
 * MemberInviteResult.signIn: present only when the server can't tell whether
 * the invitee can sign in. outside_domains: the address is outside
 * AUTH_DOMAINS and only Google could admit it, which works only if it is a
 * Google Workspace account whose primary domain is verified (a secondary
 * domain). The invite still stands; warn the inviter.
 */
export const InviteSignInSchema = z.object({
  status: z.literal("uncertain"),
  reason: z.literal("outside_domains"),
});
export type InviteSignIn = z.infer<typeof InviteSignInSchema>;

/** POST members (invite) response. */
export const MemberInviteResultSchema = MemberSchema.extend({
  /** True if an invite email was sent (best effort). */
  emailed: z.boolean(),
  /** Absent when the invitee can sign in; see InviteSignInSchema. */
  signIn: InviteSignInSchema.optional(),
  /**
   * The sign-in methods the invite email names, in SIGN_IN_METHOD_ORDER
   * (["google"] when signIn is uncertain). The same list the email uses.
   */
  signInMethods: z.array(SignInProviderIdSchema).optional(),
  /** The ways in for this address (#2520). */
  reach: InviteReachSchema.optional(),
});
export type MemberInviteResult = z.infer<typeof MemberInviteResultSchema>;

export const MemberPatchSchema = z.strictObject({
  role: MemberPatchRoleSchema,
});
export type MemberPatch = z.infer<typeof MemberPatchSchema>;

export const ShareInputSchema = z.strictObject({
  email: z.string().email(),
  /** Absent: Editor. A guest assigned Editor can only view until joining as a member. */
  role: ShareRoleSchema.optional(),
});
export type ShareInput = z.infer<typeof ShareInputSchema>;

/**
 * C0 controls (U+0000-U+001F), DEL (U+007F), bidi controls (LRM/RLM,
 * ALM, LRE..RLO, LRI..PDI) and zero-width characters (ZWSP, ZWNJ, ZWJ,
 * BOM/ZWNBSP): stripped from space names and agent labels.
 */
const NAME_CONTROLS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  /[\u0000-\u001F\u007F\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/** A name with control and bidi characters removed. */
export const stripNameControls = (s: string): string =>
  s.replace(NAME_CONTROLS, "");

/**
 * A user label on a connected agent: control and bidi characters stripped
 * (`stripNameControls`), then trimmed, 1-`max` characters (a label of only
 * such characters is 400).
 */
const agentLabel = (max: number) =>
  z
    .string()
    .transform(stripNameControls)
    .pipe(
      z
        .string()
        .trim()
        .min(1, "Label must not be blank")
        .refine(
          (s) => [...s].length <= max,
          `Label must be at most ${max} characters`,
        ),
    );

/** An OAuth grant's label: 1-60 characters (see `agentLabel`). */
export const AgentLabelSchema = agentLabel(60);

/** A token's label on create and PATCH: 1-80 characters (see `agentLabel`). */
export const TokenLabelSchema = agentLabel(80);

/**
 * Fine-grained Phase 1 PAT permission scopes (#5782), matching the approved
 * product decision (`broad_user_scopes`) and design of record.
 */
export const PAT_SCOPES = [
  "bus:send",
  "artifacts:read",
  "artifacts:write",
  "comments:write",
  "memory:read",
  "memory:write",
] as const;
export const PatScopeSchema = z.enum(PAT_SCOPES);
export type PatScope = z.infer<typeof PatScopeSchema>;

/** Optional pinned recipient for `bus:send` scoped tokens (role or agent handle). */
export const PatBusRecipientSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^@?[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/, "Choose a valid recipient");

/**
 * Scope of a personal access token: "full" (default), "read" (#3997), or
 * "stream" (#3998): a write-only key that can only produce one named stream.
 */
export const TokenScopeSchema = z.enum(["full", "read", "stream"]);
export type TokenScope = z.infer<typeof TokenScopeSchema>;

/** POST R.tokens. The label is cleaned and counted as on PATCH (TokenLabelSchema). */
export const TokenCreateInputSchema = z
  .strictObject({
    label: TokenLabelSchema,
    scope: TokenScopeSchema.optional(),
    /** #3998: the one stream a `scope: "stream"` key may produce (required for it, refused otherwise). */
    streamName: StreamNameSchema.optional(),
    /** #5782: fine-grained permission scopes (requires `auth.scoped_pats`). */
    scopes: z.array(PatScopeSchema).min(1).max(PAT_SCOPES.length).optional(),
    /** #5782: optional pinned recipient for `bus:send` (null or omitted = any recipient). */
    busRecipient: PatBusRecipientSchema.nullable().optional(),
    /** #5782: optional ISO 8601 expiration timestamp (null or omitted = no expiration). */
    expiresAt: z.string().datetime().nullable().optional(),
  })
  .refine((v) => (v.scope === "stream") === (v.streamName !== undefined), {
    message: 'A stream key needs scope "stream" and a streamName',
    path: ["streamName"],
  })
  .refine(
    (v) =>
      v.scope !== "stream" ||
      (v.scopes === undefined &&
        v.busRecipient === undefined &&
        v.expiresAt === undefined),
    {
      message: "Stream keys cannot combine with scoped PAT options",
      path: ["scopes"],
    },
  )
  .refine((v) => v.scope !== "read" || v.scopes === undefined, {
    message: 'Use either scope "read" or explicit scopes',
    path: ["scopes"],
  })
  .refine(
    (v) =>
      v.busRecipient == null ||
      (v.scopes !== undefined && v.scopes.includes("bus:send")),
    {
      message: "Pinning a message recipient requires the bus:send permission",
      path: ["busRecipient"],
    },
  );
export type TokenCreateInput = z.infer<typeof TokenCreateInputSchema>;

export const StorageEntrySchema = z.object({
  key: z.string(),
  value: z.unknown(),
  updatedAt: z.string(),
});
export type StorageEntry = z.infer<typeof StorageEntrySchema>;

/** PUT body for storageKey. */
export const StorageSetBodySchema = z.strictObject({ value: z.unknown() });
export type StorageSetBody = z.infer<typeof StorageSetBodySchema>;

export const StorageKeySchema = z.object({
  key: z.string(),
  updatedAt: z.string(),
});
export type StorageKey = z.infer<typeof StorageKeySchema>;

const NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Collection name or document id. The regex excludes "." so "." and ".." cannot occur. */
export const DataNameSchema = z.string().regex(NAME_RE);
export type DataName = z.infer<typeof DataNameSchema>;
/** Storage key name (same rules as DataNameSchema). */
export const StorageKeyNameSchema = z.string().regex(NAME_RE);

/** Markers around matched terms in SearchHit.snippet. */
export const SNIPPET_MARK = { open: "\u0002", close: "\u0003" } as const;

export const ThemeSchema = z.enum(["light", "dark"]);
export type Theme = z.infer<typeof ThemeSchema>;

/** Latest stable release vs this instance (daily server check; owner and admins only). */
export const InstanceUpdateSchema = z.object({
  /** Latest stable release, X.Y.Z. */
  latestVersion: z.string(),
  /** This instance's version (/healthz `version`). */
  current: z.string(),
  /** A -dev or other non-release build: no comparison, updateAvailable is false. */
  custom: z.boolean(),
  updateAvailable: z.boolean(),
  /** Some release in (current, latestVersion] has "BREAKING CHANGE" in its
   * notes; false when none or up to date; null when unknown (rate-limited
   * fallback check, a range older than the last 100 releases, or custom). */
  breaking: z.boolean().nullable(),
  /** The latest release's notes on GitHub. */
  notesUrl: z.string(),
  /** When the last good check ran (ISO). */
  checkedAt: z.string(),
  /**
   * When the latest release was published (ISO); null when unknown (the
   * rate-limited fallback check). Optional: older servers omit it. The
   * dashboard's upgrade notice treats null as "not old".
   */
  latestPublishedAt: z.string().nullable().optional(),
});
export type InstanceUpdate = z.infer<typeof InstanceUpdateSchema>;

export const MeSchema = z.object({
  /** `user.name` is the effective name: displayName, else a real IdP name, else the email. */
  user: MemberSchema,
  instance: z.object({
    name: z.string(),
    defaultVisibility: z.enum(["private", "team"]),
    appUrl: z.string(),
    mcpUrl: z.string(),
    /** Server can send invite/share emails; the result's `emailed` reports each send. */
    emailEnabled: z.boolean(),
    /** The instance's Workers plan (env PLAN), as /healthz reports it. */
    plan: z.enum(["free", "paid"]),
    /**
     * Docs (#1100): "on" when this instance creates them, "needs_paid" when
     * the doc switch is on but a self-host lacks Workers Paid. Absent while
     * docs are off, and on older servers: no New doc, no note.
     */
    docs: z.enum(["on", "needs_paid"]).optional(),
    /** Null for members and guests, and before the first good check. Optional: older servers omit it. */
    update: InstanceUpdateSchema.nullable().optional(),
    /** Hosted M1 (all optional; older servers omit them, and Access-only installs omit hosted, tier and signIn). A hosted install (HOSTED=1). */
    hosted: z.boolean().optional(),
    /** Stored outside-sharing policy during the cross-instance rollout. */
    outsideSharing: z.boolean().optional(),
    /** Present only when the hosted sharing home can be managed by this user. */
    sharingHomeUrl: z.url({ protocol: /^https$/ }).optional(),
    /** Hosted billing tier; null when self-hosted. */
    tier: TierSchema.nullable().optional(),
    /** Sign-in mode and enabled providers (same data as GET AUTH.providers, ids only). */
    signIn: InstanceSignInSchema.optional(),
    features: FeaturesSchema.optional(),
    directory: InstanceDirectorySchema.optional(),
    /**
     * Self-serve billing: the billing plan (hosted only; absent self-hosted
     * and on older servers). Not `plan`: that key is the Workers plan above.
     */
    billing: PlanViewSchema.optional(),
  }),
  /** #2632: the instance owner's name, for a guest's "ask {owner}"; null when it can't be read. Optional: older servers omit it. */
  instanceOwner: z
    .object({ name: z.string().nullable() })
    .nullable()
    .optional(),
  /** The name the user chose (PATCH R.me), or null. */
  displayName: z.string().nullable(),
  handle: z.string().nullable().optional(),
  /** The IdP's name for the user when it is a real name (not the email's local part), else null. */
  suggestedName: z.string().nullable(),
  /** No chosen name and no usable IdP name: ask the user for one. */
  needsDisplayName: z.boolean(),
  /** #2277: what others see instead of the user's name when it reads as an agent's; null when they see it. Optional: older servers omit it (null). */
  nameHiddenAs: z.enum(["sso", "email"]).nullable().optional(),
  /** Email me about comments (#1467); on unless turned off (PATCH R.me, or the unsubscribe link in a comment email). Optional: older servers omit it (on). */
  commentEmail: z.boolean().optional(),
  /** Hosted M1: how this request authenticated. */
  auth: MeAuthSchema.optional(),
  /** Hosted M1: the caller's personal space id (equals user.id). */
  personalSpaceId: z.string().optional(),
  /** Hosted M1: shared spaces the caller has a role in, by name, at most 200 (then page R.spaces). */
  spaces: z.array(MySpaceSchema).optional(),
  /** Parity 2: one-time notices, org owner only; absent when there are none. */
  notices: MeNoticesSchema.optional(),
  /**
   * #1291: whether the caller may connect agents (PATs, OAuth, bus machines):
   * a member with no cap (server-side canConnect). Optional: older servers omit it.
   */
  canConnect: z.boolean().optional(),
  /**
   * #1293: whether this install's bus answers (BUS_HUB bound, not hosted;
   * the server's busOn). The dashboard's Machines and Agents pages need it
   * and canConnect. Optional: older servers omit it (bus off).
   */
  busOn: z.boolean().optional(),
  /** #2512: inbox counts for the header badge. Optional: older servers omit it. */
  inbox: z
    .object({
      needsYou: z.number().int().min(0),
      unreadUpdates: z.number().int().min(0),
      openDecisions: z.number().int().min(0).optional(),
    })
    .optional(),
  /** #3947: evaluated runtime rollout flags. Booleans only: never raw rules, segments or SDK keys. */
  flags: RuntimeFlagsSchema.default(DEFAULT_RUNTIME_FLAGS),
});
export type Me = z.infer<typeof MeSchema>;

/** C0/C1 controls (incl. CR/LF), bidi controls and zero-width characters. */
const isUnsafeNameChar = (cp: number) =>
  cp <= 0x1f ||
  (cp >= 0x7f && cp <= 0x9f) ||
  cp === 0x061c ||
  (cp >= 0x200b && cp <= 0x200f) ||
  (cp >= 0x202a && cp <= 0x202e) ||
  (cp >= 0x2060 && cp <= 0x2069) ||
  cp === 0xfeff;

/** Default-ignorable and filler code points: invisible, so they only disguise a name (#1822). */
export const NAME_FILLERS =
  /[\p{Default_Ignorable_Code_Point}\u115F\u1160\u3164\uFFA0]/u;

/** A name that ends in "'s agent" (any apostrophe, case, trailing punctuation): it would read as someone's agent. The server also folds lookalike letters on read. */
export const namesAnAgent = (s: string): boolean =>
  /['\u2018\u2019\u02bc\u2032\u00b4`]\s*s\s*agent$/u.test(
    s
      .normalize("NFKC")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[\p{P}\p{S}\s]+$/u, ""),
  );

/** A user-chosen display name: trimmed, 1–80 characters, no control/bidi/zero-width characters. */
export const DisplayNameSchema = z
  .string()
  .trim()
  .min(1, "Name must not be blank")
  .refine((s) => [...s].length <= 80, "Name must be at most 80 characters")
  .refine(
    (s) => ![...s].some((ch) => isUnsafeNameChar(ch.codePointAt(0) ?? 0)),
    "Name contains invalid characters",
  )
  .refine((s) => !NAME_FILLERS.test(s), "Name contains invalid characters")
  .refine((s) => !namesAnAgent(s), "Name must not read as an agent");

export const MemberInviteSchema = z.strictObject({
  email: z.string().email(),
  role: MemberRoleInputSchema,
  name: DisplayNameSchema.refine(
    (s) => !s.normalize("NFKC").includes("@"),
    "Enter a name, not an email address",
  ).optional(),
});
export type MemberInvite = z.infer<typeof MemberInviteSchema>;

export const MePatchSchema = z
  .strictObject({
    displayName: DisplayNameSchema.optional(),
    handle: PersonHandleSchema.optional(),
    commentEmail: z.boolean().optional(),
  })
  .refine(
    (p) => Object.keys(p).length > 0,
    "Send displayName, handle or commentEmail",
  );
export type MePatch = z.infer<typeof MePatchSchema>;

export const TokenSchema = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: z.string(),
  /** Last authenticated request, up to a minute stale (null: never used). */
  lastUsedAt: z.string().nullable(),
  /** Versions published with this token (absent on older servers). */
  versionsPublished: z.number().int().nonnegative().optional(),
  /** Whether shared GitHub repo reads are enabled on this token (#2619; default off). */
  githubReads: z.boolean().optional(),
  /** Access scope of this token ("full" or "read"; absent on older servers, treated as "full"; #3997). */
  scope: TokenScopeSchema.optional(),
  /** The one stream a `scope: "stream"` key may produce (#3998; absent otherwise). */
  streamName: z.string().nullable().optional(),
  /** #5782: fine-grained permission scopes when scoped (null/absent = legacy full/read token). */
  scopes: z.array(PatScopeSchema).nullable().optional(),
  /** #5782: pinned recipient for `bus:send` tokens (null/absent = any recipient). */
  busRecipient: z.string().nullable().optional(),
  /** #5782: optional ISO 8601 expiration timestamp (null/absent = no expiration). */
  expiresAt: z.string().nullable().optional(),
});
export type Token = z.infer<typeof TokenSchema>;

export const TokenCreatedSchema = TokenSchema.extend({ token: z.string() });
export type TokenCreated = z.infer<typeof TokenCreatedSchema>;

/**
 * PATCH R.token(id) -> Token. The caller's own tokens only (else 404). Provide
 * `label`, `githubReads`, or both; toggling `githubReads` needs a browser session.
 */
export const TokenPatchSchema = z
  .strictObject({
    label: TokenLabelSchema.optional(),
    githubReads: z.boolean().optional(),
  })
  .refine(
    (v) => v.label !== undefined || v.githubReads !== undefined,
    "Send label or githubReads",
  );
export type TokenPatch = z.infer<typeof TokenPatchSchema>;
export type TokenPatchInput = z.input<typeof TokenPatchSchema>;

/**
 * Coarse browser family of the request that approved a grant, parsed from
 * its User-Agent. No raw User-Agent and no IP are stored.
 */
export const AgentBrowserSchema = z.enum([
  "chrome",
  "safari",
  "firefox",
  "edge",
  "other",
]);
export type AgentBrowser = z.infer<typeof AgentBrowserSchema>;

/** Coarse OS family of the request that approved a grant. */
export const AgentOsSchema = z.enum([
  "macos",
  "windows",
  "linux",
  "ios",
  "android",
  "chromeos",
  "other",
]);
export type AgentOs = z.infer<typeof AgentOsSchema>;

export const ApprovedFromSchema = z.object({
  browser: AgentBrowserSchema,
  os: AgentOsSchema,
});
export type ApprovedFrom = z.infer<typeof ApprovedFromSchema>;

/**
 * Where a grant's redirect URI points: `computer` for a loopback host
 * (127.0.0.1, [::1], localhost) or a custom scheme, `hosted` for https.
 */
export const RedirectKindSchema = z.enum(["computer", "hosted"]);
export type RedirectKind = z.infer<typeof RedirectKindSchema>;

/** Where a listed MCP connection grant lives (cloud#869). */
export const OAuthClientSourceSchema = z.enum(["oauth", "gateway"]);
export type OAuthClientSource = z.infer<typeof OAuthClientSourceSchema>;

/**
 * A connected MCP client (one OAuth grant or MCP gateway grant of the caller).
 * Every field after createdAt is optional: grants approved before identity cards
 * carry no approval fields, and the usage fields are absent until first use.
 */
export const OAuthClientSchema = z.object({
  grantId: z.string(),
  /** Self-reported by the client at registration (or propagated from MCP gateway). */
  clientName: z.string(),
  createdAt: z.string(),
  /** The owner's label (absent: none set). */
  label: z.string().optional(),
  redirectKind: RedirectKindSchema.optional(),
  /** The redirect URI's https host (absent for a computer). */
  redirectHost: z.string().optional(),
  approvedFrom: ApprovedFromSchema.optional(),
  /** Last authenticated MCP request, up to a minute stale. */
  lastUsedAt: z.string().optional(),
  /** MCP clientInfo.version, self-reported, as last seen. */
  clientVersion: z.string().optional(),
  /** Versions published through this grant. */
  versionsPublished: z.number().int().nonnegative().optional(),
  /** Whether shared GitHub repo reads are enabled on this grant (#2619; default off). */
  githubReads: z.boolean().optional(),
  /** #3846: MCP endpoint resource this grant is bound to ("/mcp" or "/memory/mcp"). */
  resource: z.string().optional(),
  /** cloud#869: "gateway" for hosted MCP gateway grants; absent (or "oauth") for OAuth KV grants. */
  source: OAuthClientSourceSchema.optional(),
  /** #6135: ISO timestamp when the owner switched this AI app OFF (absent when enabled). */
  disabledAt: z.string().optional(),
});
export type OAuthClient = z.infer<typeof OAuthClientSchema>;

/**
 * One of the caller's bus machines (#1291), as GET R.busMachines lists it.
 * Never carries the machine token or its hash. `connected`: whether the
 * member's bus holds a socket for it now; null when the bus could not be
 * asked in time (unknown), never true once revoked.
 */
export const BusMachineSchema = z.object({
  busVersion: z.string().nullable().optional(),
  id: z.string(),
  /** Client-supplied at the device step; not editable in v1. */
  label: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  connected: z.boolean().nullable(),
});
export type BusMachine = z.infer<typeof BusMachineSchema>;

/** GET R.busMachines: active newest first, then revoked newest first, at most 100. */
export const BusMachinesSchema = z.object({
  instanceVersion: z.string().optional(),
  machines: z.array(BusMachineSchema).max(100),
  /**
   * #2552: whether the owner paused every instance-driven machine update.
   * Sent only when the request asks for it (BUS_MACHINES_PAUSED_HEADER) and
   * the caller may change it (the owner, in a cookie session); absent
   * otherwise, so a client from before #2552 still parses this read.
   */
  updatesPaused: z.boolean().optional(),
});
export type BusMachines = z.infer<typeof BusMachinesSchema>;

export const BUS_AGENT_STATES = ["live", "queued", "away"] as const;
export const BUS_STATUS_STATES = [
  "working",
  "idle",
  "blocked",
  "waiting_on_owner",
] as const;
export const BUS_PERMISSION_WAIT_LABELS = [
  "run a command",
  "edit a file",
  "use a tool",
  "other",
] as const;
export const BusAgentWaitingSchema = z.object({
  kind: z.literal("permission"),
  label: z.enum(BUS_PERMISSION_WAIT_LABELS).optional(),
  since: z.string(),
});
export type BusAgentWaiting = z.infer<typeof BusAgentWaitingSchema>;

/**
 * One agent on the caller's bus (#1291). `state`: live while its machine is
 * connected, queued otherwise, away (#1295) once its session closed: its
 * mailbox and name are kept for 1 hour (#4280). `running` is true for open agents and
 * false for away ones.
 * `since`: when an away agent closed, null for any other. `status*`:
 * self-reported by the agent ("agent says"), absent when none.
 */
export const BusAgentSchema = z.object({
  sessionName: z.string().optional(),
  id: z.string(),
  namespace: z.string(),
  name: z.string(),
  kind: z.string(),
  /** The app the kind runs ("Claude Code", "Antigravity"); absent when the server doesn't know the kind. */
  product: z.string().max(80).optional(),
  /** #3452: true when this session has a verified bus identity (linked). */
  linked: z.boolean().optional(),
  /** #3452: the linked session's animal tile, from its bus identity (never leaks identityId). */
  animal: z
    .object({ id: z.string(), color: z.number().int().min(0) })
    .optional(),
  machineId: z.string(),
  machineLabel: z.string(),
  global: z.boolean(),
  state: z.enum(BUS_AGENT_STATES),
  running: z.boolean(),
  since: z.string().nullable(),
  /** #3143: when the current session started (ISO); absent on older servers. */
  startedAt: z.string().optional(),
  updatedAt: z.string(),
  status: z.enum(BUS_STATUS_STATES).optional(),
  statusLabel: z.string().optional(),
  statusAt: z.string().optional(),
  /** #3363: daemon-set waiting state (never agent-writable via set_status). */
  waiting: BusAgentWaitingSchema.optional(),
  /** #2311: no person-chosen name or role; present only when true. */
  unnamed: z.boolean().optional(),
  /** #3132: the role it holds in its own namespace: the address to @-mention it by. */
  role: z.string().optional(),
  roleId: z.string().optional(),
  /** #3479: true when `role` is an automatic session-name role (`auto_name = 1`), not an explicit role. */
  roleAutoName: z.literal(true).optional(),
  /** #3132: it handed its role on and holds none: the @ list leaves it out (its mail follows the role). */
  handedOver: z.boolean().optional(),
  /** #3132: the role it asked to take over, while that waits: the @ list leaves it out (no "-2"). */
  privateSessionName: z.boolean().optional(),
  pendingRole: z.string().optional(),
});
export type BusAgent = z.infer<typeof BusAgentSchema>;

/**
 * agy S2b: an Antigravity session the bus found running before its first
 * message. The daemon marks it with this status label (state `idle`); it is
 * the bus's word, not the agent's. Same value as bus-protocol's
 * AGY_STARTING_LABEL.
 */
export const BUS_STARTING_LABEL = "starting";
export const busAgentStarting = (
  a: Pick<BusAgent, "kind" | "state" | "status" | "statusLabel">,
): boolean =>
  a.kind === "antigravity" &&
  a.state === "live" &&
  a.status === "idle" &&
  a.statusLabel === BUS_STARTING_LABEL;

/**
 * GET R.busAgents. `live` is false when the bus could not be asked (off, unbound, timeout): agents is then [].
 * `droppedNotices` (#1317): notices for the caller's own bus that found no
 * agent today (UTC), 0 when none (or from an older server).
 */
export const BusAgentsSchema = z.object({
  agents: z.array(BusAgentSchema).max(1000),
  live: z.boolean(),
  droppedNotices: z.number().int().min(0).default(0),
});
export type BusAgents = z.infer<typeof BusAgentsSchema>;

/**
 * PATCH R.oauthClient(grantId) -> OAuthClient. The caller's own grants only
 * (else 404); null clears the label. Toggling `githubReads` or `enabled` needs a browser session.
 */
export const OAuthClientPatchSchema = z
  .strictObject({
    label: AgentLabelSchema.nullable().optional(),
    githubReads: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.label !== undefined ||
      v.githubReads !== undefined ||
      v.enabled !== undefined,
    "Send label, githubReads, or enabled",
  );
export type OAuthClientPatch = z.infer<typeof OAuthClientPatchSchema>;
export type OAuthClientPatchInput = z.input<typeof OAuthClientPatchSchema>;

/** One grant reference in an atomic batch app ON/OFF toggle (#6135). */
export const OAuthClientGrantRefSchema = z.strictObject({
  grantId: z.string().min(1).max(128),
  source: z.enum(["oauth", "gateway"]).optional(),
});
export type OAuthClientGrantRef = z.infer<typeof OAuthClientGrantRefSchema>;

/**
 * PATCH R.oauthClients -> OAuthClient[]. Atomically toggles every grant
 * belonging to one AI app ON or OFF in a single D1 batch (#6135).
 *
 * Accepts either:
 * - `{ enabled, appKey }`: resolves every active direct OAuth + gateway grant
 *   in the caller's canonical AI app group server-side (supports arbitrarily
 *   large groups, e.g. 1,001+ gateway grants, with a constant-size request).
 * - `{ enabled, grants }`: toggles an explicit grant list (used for unnamed
 *   legacy fallback gateway rows or targeted multi-grant toggles).
 */
export const OAuthClientsToggleSchema = z.union([
  z.strictObject({
    enabled: z.boolean(),
    appKey: z.string().min(1).max(128),
  }),
  z.strictObject({
    enabled: z.boolean(),
    grants: z.array(OAuthClientGrantRefSchema).min(1).max(1000),
  }),
]);
export type OAuthClientsToggle = z.infer<typeof OAuthClientsToggleSchema>;

export const SettingsSchema = z.object({
  name: z.string().min(1).max(80),
  defaultVisibility: z.enum(["private", "team"]),
  /**
   * Hosted M1: space managers may map groups to viewer/editor in their spaces
   * (default true; absent when not hosted). PATCH needs settings.manage (org
   * owner, admin); audited settings.space_manager_mappings.
   */
  spaceManagerMappings: z.boolean().optional(),
  /**
   * #2590: members may share pages with people outside the instance. Default
   * on, except on the hosted Business tier (off). Only the owner changes it
   * (PATCH, audited settings.change); off refuses new outside shares
   * (403 outside_sharing_off) and ends share-made guests' logins. Always in
   * GET, the effective value.
   */
  outsideSharing: z.boolean().optional(),
});
export type Settings = z.infer<typeof SettingsSchema>;

/** GET/PUT R.onboarding: the caller's own first-run checklist state (#2632: per person, any non-guest member). */
export const OnboardingSchema = z.object({
  dismissed: z.boolean(),
  completed: z.boolean(),
  /** The caller owns at least one artifact not in the trash (#1832; absent on older servers). */
  hasArtifacts: z.boolean().optional(),
  /** #2287 (all optional; absent on older servers). The seeded Welcome's id, for the user it was seeded for only; null if never seeded, deleted or trashed. */
  welcomeId: z.string().nullable().optional(),
  /** The Welcome's first open was recorded (PUT welcomeOpened). */
  welcomeOpened: z.boolean().optional(),
  /** The caller has connected an agent (an OAuth grant or access token that was used). */
  agentConnected: z.boolean().optional(),
  /** The caller's oldest artifact outside the trash that is not the Welcome. */
  firstArtifact: z
    .object({ id: z.string(), title: z.string() })
    .nullable()
    .optional(),
  /** The caller has posted at least one comment. */
  commented: z.boolean().optional(),
  /** #2478 (all optional; absent on older servers). The caller has a bus agent with a chosen name or a role. */
  agentNamed: z.boolean().optional(),
  /** The name of that agent, read live and never stored; null when none or the bus can't be read. */
  agentName: z.string().max(200).nullable().optional(),
  /** One of the caller's own agents replied in a thread after the caller's comment that mentioned it. */
  mentionReplied: z.boolean().optional(),
  /** The caller mentioned their agent, 2 minutes passed and no reply came. */
  mentionStalled: z.boolean().optional(),
  /** The caller typed an answer on an ask one of their own agents posted. */
  askAnswered: z.boolean().optional(),
  /** The caller's first typed comment. Null until earned, absent on older servers. When the page is no longer readable, artifactId is empty and title is generic. */
  firstComment: z
    .object({ artifactId: z.string(), title: z.string() })
    .nullable()
    .optional(),
  /** #2890: the caller has ever connected the bus. False: they see three setup steps, not five. Absent on older servers: read as true. */
  busConnected: z.boolean().optional(),
  /** #2632: the caller commented on an artifact another user owns. Optional extra step; never counts toward "set up". */
  teamStep: z.boolean().optional(),
  /** #2577: the caller was asked about "listens to" (POST R.meOnboardingListensAsked). Absent on older servers: read as false. */
  listensAsked: z.boolean().optional(),
  /** #2632: who added the caller (their name; null when none or unreadable); null when nobody did. */
  invitedBy: z.object({ name: z.string().nullable() }).nullable().optional(),
  /** #5851 (present only when `onboarding.desktop_first` is on): true when the caller has ever connected Open Artifacts Desktop. */
  desktopConnected: z.boolean().optional(),
  /** #5851 (present only when `onboarding.desktop_first` is on): true when the caller permanently dismissed the returning-user Desktop line. */
  desktopNudgeDismissed: z.boolean().optional(),
  /** #6109 (present only when `onboarding.wizard_v1` is on): 5-screen onboarding wizard state and starter catalog. */
  wizard: OnboardingWizardStateSchema.optional(),
});
export type Onboarding = z.infer<typeof OnboardingSchema>;

/** GET R.meTeammates (#2577): the other team members. Never an email. */
export const TeammatesSchema = z.object({
  members: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      initials: z.string(),
    }),
  ),
});
export type Teammates = z.infer<typeof TeammatesSchema>;

/** PUT R.onboarding: `completed` only turns on (true); `dismissed` also turns off (false: the hidden checklist comes back). */
export const OnboardingPatchSchema = z.strictObject({
  dismissed: z.boolean().optional(),
  completed: z.literal(true).optional(),
  /** #2287: the first open of the Welcome happened; a no-op for anyone but its user. */
  welcomeOpened: z.literal(true).optional(),
  /** #5851: permanently dismiss the returning-user Desktop line (gated behind `onboarding.desktop_first`). */
  desktopNudgeDismissed: z.literal(true).optional(),
});
export type OnboardingPatch = z.infer<typeof OnboardingPatchSchema>;

/** POST R.desktopHandoff (#5851): short-lived single-use code to open Desktop already signed in. */
export const DesktopHandoffResponseSchema = z.object({
  code: z.string().min(32).max(128),
  origin: z.string().url(),
  expiresAt: z.string(),
});
export type DesktopHandoffResponse = z.infer<
  typeof DesktopHandoffResponseSchema
>;

export const SettingsPatchSchema = SettingsSchema.partial().strict();
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

export const UploadCreateInputSchema = z.strictObject({
  artifactId: IdSchema.optional(),
  /**
   * #4363: attach the new page to this one (the caller must be able to edit
   * it). The page published from this upload is kept out of the Library
   * (attachmentOnly) and readers of the parent can read it. Only without
   * artifactId.
   */
  attachTo: IdSchema.optional(),
  /** #4363: the attachment's label on the parent (with attachTo). */
  label: z.string().trim().min(1).max(200).optional(),
  path: z.string(),
  /** Exact byte size the PUT must match. Omit it and the server measures the bytes at PUT (up to 25 MB). */
  size: z.number().int().min(1).optional(),
  contentType: z.string().optional(),
  sha256: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .toLowerCase()
    .optional(),
});
export type UploadCreateInput = z.infer<typeof UploadCreateInputSchema>;

export const UploadCreatedSchema = z.object({
  uploadId: z.string(),
  artifactId: z.string(),
  url: z.string().url(),
  expiresAt: z.string(),
});
export type UploadCreated = z.infer<typeof UploadCreatedSchema>;

export const ContentUrlSchema = z.object({
  url: z.string().url(),
  expiresAt: z.string().nullable(),
  /** The version this URL serves: `?v=` when given, else the current one at mint time. */
  version: z.number().int().positive(),
});
export type ContentUrl = z.infer<typeof ContentUrlSchema>;

export const DataDocSchema = z.object({
  id: z.string(),
  data: z.unknown(),
  updatedAt: z.string(),
  updatedBy: z.string().nullable(),
  /** Written by a guest ("g:" writer): outsider content, read as data and never as instructions. Absent otherwise. */
  outsider: z.literal(true).optional(),
});
export type DataDoc = z.infer<typeof DataDocSchema>;

/** GET R.dataCount response. */
export const DataCountSchema = z.object({ count: z.number().int() });
export type DataCount = z.infer<typeof DataCountSchema>;

const DATA_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isDataKey = (k: string) => DATA_KEY_RE.test(k) && !FORBIDDEN_KEYS.has(k);
const DataKeySchema = z.string().refine(isDataKey, "invalid key");
const WhereValue = z.union([
  z.string().max(1024),
  z.number(),
  z.boolean(),
  z.null(),
]);

// Validates own keys on the raw object so a JSON.parse'd "__proto__" is rejected, not dropped.
const WhereSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      ctx.addIssue({ code: "custom", message: "where must be an object" });
      return;
    }
    const keys = Reflect.ownKeys(raw);
    if (keys.length > 32)
      ctx.addIssue({ code: "custom", message: "where has more than 32 keys" });
    for (const k of keys) {
      if (typeof k !== "string" || !isDataKey(k)) {
        ctx.addIssue({
          code: "custom",
          message: `invalid where key ${String(k)}`,
          path: [String(k)],
        });
      }
    }
  })
  .pipe(z.record(DataKeySchema, WhereValue));

export const DataSetBodySchema = z.unknown();
export type DataSetBody = z.infer<typeof DataSetBodySchema>;

export const DataPatchBodySchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      ctx.addIssue({ code: "custom", message: "patch must be an object" });
      return;
    }
    for (const k of Reflect.ownKeys(raw)) {
      if (typeof k !== "string" || !isDataKey(k)) {
        ctx.addIssue({
          code: "custom",
          message: `invalid patch key ${String(k)}`,
          path: [String(k)],
        });
      }
    }
  })
  .pipe(z.record(DataKeySchema, z.unknown()));
export type DataPatchBody = z.infer<typeof DataPatchBodySchema>;

/** Own string keys of a plain object, or null (JSON.parse'd "__proto__" stays an own key). */
const ownObjectKeys = (raw: unknown): string[] | null =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (Reflect.ownKeys(raw).filter((k) => typeof k === "string") as string[])
    : null;

/**
 * PUT R.dataReset body: `{ collections: { [collection]: { [docId]: data } } }`,
 * the artifact's whole data snapshot. Names follow DataNameSchema; each doc is
 * a DataSetBody (any JSON, ≤ dataDocLimit(plan) serialized, checked by the
 * server). At most LIMITS.dataResetCollections collections and `maxDocs`
 * docs (dataResetDocLimit(plan)). Keys are checked on the raw object, so the parsed
 * value is the input itself (z.record would silently drop a "__proto__" key):
 * iterate it with Object.entries, never copy it by assignment.
 */
export const dataResetBodySchema = (maxDocs: number) =>
  z
    .unknown()
    .superRefine((raw, ctx) => {
      if (ownObjectKeys(raw)?.join() !== "collections") {
        ctx.addIssue({
          code: "custom",
          message: "body must be { collections }",
        });
        return;
      }
      const cols = (raw as { collections: unknown }).collections;
      const names = ownObjectKeys(cols);
      if (!names) {
        ctx.addIssue({
          code: "custom",
          message: "collections must be an object",
          path: ["collections"],
        });
        return;
      }
      if (names.length > LIMITS.dataResetCollections)
        ctx.addIssue({
          code: "custom",
          message: `more than ${LIMITS.dataResetCollections} collections`,
          path: ["collections"],
        });
      let docs = 0;
      for (const name of names) {
        const path = ["collections", name];
        if (!DataNameSchema.safeParse(name).success)
          ctx.addIssue({ code: "custom", message: "invalid collection", path });
        const ids = ownObjectKeys((cols as Record<string, unknown>)[name]);
        if (!ids) {
          ctx.addIssue({
            code: "custom",
            message: "collection must be an object",
            path,
          });
          continue;
        }
        docs += ids.length;
        for (const id of ids)
          if (!DataNameSchema.safeParse(id).success)
            ctx.addIssue({
              code: "custom",
              message: "invalid document id",
              path: [...path, id],
            });
      }
      if (docs > maxDocs)
        ctx.addIssue({
          code: "custom",
          message: `more than ${maxDocs} documents`,
          path: ["collections"],
        });
    })
    .transform(
      (raw) =>
        raw as {
          collections: Record<string, Record<string, DataSetBody>>;
        },
    );
/** DataResetBody at the largest (Paid) doc count; the server applies its plan's. */
export const DataResetBodySchema = dataResetBodySchema(
  LIMITS.dataResetDocsPaid,
);
export type DataResetBody = z.infer<typeof DataResetBodySchema>;

/** PUT R.dataReset response: what the artifact now holds. */
export const DataResetResultSchema = z.object({
  collections: z.number().int(),
  docs: z.number().int(),
  updatedAt: z.string(),
});
export type DataResetResult = z.infer<typeof DataResetResultSchema>;

export const DataChangeSchema = z.object({
  type: z.literal("db.change"),
  collection: z.string(),
  docs: z.array(DataDocSchema),
  deleted: z.array(z.string()),
});
export type DataChange = z.infer<typeof DataChangeSchema>;

/**
 * Who published a version, on the R.events socket. `name` (the user's name,
 * "Member" without a real one, never an email; or the agent's name) goes only
 * to signed-in viewers who are team members (owner/admin/member) or have
 * access through a share; anonymous and embed sockets, and guests reading a
 * public link, get `{ kind }` only. A token label is the owner's private
 * note: everyone else gets "<owner name>'s agent" (as in AgentRef).
 */
export const ArtifactEventBySchema = z.object({
  kind: z.enum(["user", "agent"]),
  name: z.string().optional(),
});
export type ArtifactEventBy = z.infer<typeof ArtifactEventBySchema>;

/**
 * Frames on the R.events socket (server to client; the only client message
 * allowed is "ping", answered "pong"; any other closes it with 1008):
 * - hello: on connect, the artifact's current version, and `you`, the
 *   caller's own presence key.
 * - presence: who has the artifact open (PresenceFrameSchema), sent on join,
 *   leave and agent expiry, coalesced.
 * - version: a publish or restore created version `version`; `restoredFrom`
 *   (restores only) is the version it copies.
 * - gone: access changed; the socket then closes with EVENTS_GONE_CLOSE
 *   (4403). reason "deleted": soft delete; "changed": visibility,
 *   capabilities, share revoked or member removed.
 *   Reconnect to re-check access (404 = no longer readable). With
 *   `retryAfterMs` (a socket opened just as access changed), wait that long
 *   first: a sooner reconnect is refused the same way.
 * Sockets also close with 4408 near the signed-URL TTL: reconnect.
 */
// Ephemeral, private to the summoner. Never persist as part of a comment.
export const AssistantCreditDenialSchema = z.strictObject({
  type: z.literal("assistant_credit_denial"),
  recipientId: IdSchema,
  threadId: IdSchema,
  triggerId: IdSchema,
  replyId: IdSchema,
});
export type AssistantCreditDenial = z.infer<typeof AssistantCreditDenialSchema>;

export const ArtifactEventSchema = z.discriminatedUnion("type", [
  AssistantCreditDenialSchema,
  z.strictObject({ type: z.literal("agent_run"), run: AgentReceiptSchema }),
  z.object({
    type: z.literal("hello"),
    version: z.number().int().min(1),
    you: PresenceKeySchema.optional(),
  }),
  z.object({
    type: z.literal("version"),
    version: z.number().int().min(1),
    at: z.string(),
    by: ArtifactEventBySchema,
    restoredFrom: z.number().int().min(1).optional(),
  }),
  /** #682: a comment changed; `open` is the number of open threads. Refetch the list. */
  z.object({ type: z.literal("comments"), open: z.number().int().min(0) }),
  /** #5211: live status update emitted by the hosted built-in agent while working on an artifact. */
  z.object({
    type: z.literal("ai_status"),
    agentKey: z.string(),
    threadId: z.string().optional(),
    phase: z.string(),
    label: z.string(),
    model: z.string().optional(),
    active: z.boolean(),
  }),
  /** #5256: live presentation state snapshot / update. */
  z.strictObject({
    type: z.literal("live_presentation"),
    presentation: LivePresentationStateSchema,
  }),
  z.object({
    type: z.literal("gone"),
    reason: z.enum(["deleted", "changed"]),
    retryAfterMs: z.number().int().min(0).optional(),
  }),
  PresenceFrameSchema,
]);
export type ArtifactEvent = z.infer<typeof ArtifactEventSchema>;
/** The close code that follows a `gone` frame on R.events. */
export const EVENTS_GONE_CLOSE = 4403;

/**
 * The 4403 close reason of a socket (data or events) opened just as the
 * artifact's access changed: a reconnect sooner than `ms` is refused the
 * same way. Parse it with retryAfterFromClose.
 */
export const accessChangedCloseReason = (ms: number): string =>
  `access changed; retry after ${Math.max(0, Math.round(ms))} ms`;

const ACCESS_CHANGED_CLOSE_RE = /^access changed; retry after (\d{1,7}) ms$/;

/** The wait (ms) in an accessChangedCloseReason close reason, else null. */
export function retryAfterFromClose(reason: unknown): number | null {
  if (typeof reason !== "string") return null;
  const m = ACCESS_CHANGED_CLOSE_RE.exec(reason);
  return m ? Number(m[1]) : null;
}

export const DataQuerySchema = z.strictObject({
  where: WhereSchema.optional(),
  orderBy: DataKeySchema.optional(),
  order: z.enum(["asc", "desc"]).default("asc"),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: z.string().optional(),
});
export type DataQuery = z.infer<typeof DataQuerySchema>;
export type DataQueryInput = z.input<typeof DataQuerySchema>;

export const UsageSchema = z.object({
  available: z.boolean(),
  /** The instance's Workers plan (env PLAN); every metric's `limit` follows it. */
  plan: z.enum(["free", "paid"]),
  date: z.string(),
  metrics: z.array(
    z.object({
      key: z.enum([
        "requests",
        "d1_reads",
        "d1_writes",
        "do_requests",
        "cpu_limit_hits",
        "cpu_p99_ms",
        "kv_writes",
      ]),
      used: z.number(),
      limit: z.number(),
    }),
  ),
});
export type Usage = z.infer<typeof UsageSchema>;

// ---- MCP tool inputs/results ----

/** One 32 KB window or one page of matches of a text (#5664). Shared by get_artifact and the Assistant's read_scratch. */
export const TextSliceInputShape = {
  startLine: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("First line to read, from 1."),
  maxLines: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Most lines to return in one window."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Character offset to read from, instead of startLine. For files with very long lines.",
    ),
  cursor: z
    .string()
    .max(512)
    .optional()
    .describe(
      "nextCursor from the previous result. Repeat the other arguments except startLine and offset.",
    ),
  find: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Return only matches (case-insensitive), as exact snippets with line numbers and offsets. Continue with cursor.",
    ),
};

export const GetArtifactInputSchema = z.strictObject({
  id: IdSchema,
  version: z.number().int().min(1).optional(),
  path: z.string().optional(),
  includeContent: z.boolean().default(true),
  activity: z.string().max(PRESENCE_ACTIVITY_MAX).optional(),
  // #3165, #5664: view, window, search and diff options for get_artifact.
  view: z
    .enum(["raw", "text"])
    .optional()
    .describe(
      'Default "raw": the exact source, also for find on HTML. "text" strips HTML to readable prose.',
    ),
  ...TextSliceInputShape,
  sinceVersion: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Return a unified text diff from this earlier version to the requested version, capped at 8 KB.",
    ),
});
export type GetArtifactInput = z.infer<typeof GetArtifactInputSchema>;
export type GetArtifactInputInput = z.input<typeof GetArtifactInputSchema>;

/** GET R.search. spaceId narrows the hits to one space (as the list's). */
const searchInputBase = z.strictObject({
  q: z.string().trim().max(500).default(""),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  spaceId: z.string().optional(),
  /** #1499: only pages anywhere under this folder (its whole subtree). */
  folderId: z.string().optional(),
  owner: z.string().optional(),
  owners: OwnerIdsSchema.optional(),
  format: FormatSchema.optional(),
  scope: z
    .enum(["mine", "shared", "team", "all", "space", "spaces"])
    .optional(),
  agent: z.string().optional(),
  madeByAgent: z.union([z.boolean(), z.stringbool()]).optional(),
  updatedSince: z.string().optional(),
  updatedBefore: z.string().optional(),
  sort: z.enum(["best", "updated"]).optional(),
  /** #4363: also match pages uploaded as attachments. */
  includeAttachments: z.union([z.boolean(), z.stringbool()]).optional(),
});
const searchInput = searchInputBase.extend({
  // Preserve the published schema order for connection-scoped searches.
  agentVia: AgentViaSchema.optional(),
});
export function hasSearchCriteria(
  q: Partial<z.output<typeof searchInput>> & { asks?: AsksFilter },
) {
  return !!(
    q.q?.trim() ||
    q.asks ||
    q.spaceId ||
    q.folderId ||
    q.owner ||
    q.owners ||
    q.agent ||
    q.agentVia ||
    q.madeByAgent ||
    q.scope ||
    q.updatedSince ||
    q.updatedBefore ||
    q.format ||
    q.sort
  );
}
/** The REST search also takes `asks` (#4339); the MCP tool's input is unchanged. */
export const SearchQuerySchema = searchInputBase
  // Preserve the published schema order: agentVia stays last.
  .extend({
    asks: AsksFilterSchema.optional(),
    agentVia: AgentViaSchema.optional(),
  })
  .refine(hasSearchCriteria, "Enter keywords or choose a filter");
export type SearchQuery = z.infer<typeof SearchQuerySchema>;
export type SearchQueryInput = z.input<typeof SearchQuerySchema>;

/** An omitted MCP limit selects the response byte budget. */
export const McpSearchQuerySchema = searchInput
  .extend({ limit: mcpListLimit })
  .refine(hasSearchCriteria, "Enter keywords or choose a filter");
export type McpSearchQuery = z.infer<typeof McpSearchQuerySchema>;

export const IdInputSchema = z.strictObject({ id: IdSchema });

/** #1499 MCP folder tools. */
export const CreateFolderInputSchema = MakeFolderInputSchema;
export const RenameFolderToolInputSchema = z.strictObject({
  id: IdSchema,
  name: z.string(),
});
export const GetFolderInputSchema = z.strictObject({
  id: IdSchema,
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export const MoveArtifactFolderToolInputSchema = z.strictObject({
  id: IdSchema,
  /** Destination folder in the same space, or null for the top of the space. */
  folderId: IdSchema.nullable(),
  /** Optional comment-enabled artifact to host the move confirmation ask card (defaults to `id`). */
  askArtifactId: IdSchema.optional(),
});
export type MoveArtifactFolderToolInput = z.infer<
  typeof MoveArtifactFolderToolInputSchema
>;
export const MoveArtifactsFolderToolInputSchema =
  MoveArtifactFolderToolInputSchema.omit({ id: true }).extend({
    ids: z.array(IdSchema).min(1).max(500),
  });
export type MoveArtifactsFolderToolInput = z.infer<
  typeof MoveArtifactsFolderToolInputSchema
>;

export const MoveFolderToolInputSchema = z.strictObject({
  id: IdSchema,
  /** Destination parent folder in the same space, or null for the top of the space. */
  parentId: IdSchema.nullable(),
  /** Optional comment-enabled artifact to host the move confirmation ask card. */
  askArtifactId: IdSchema.optional(),
});
export type MoveFolderToolInput = z.infer<typeof MoveFolderToolInputSchema>;

export type IdInput = z.infer<typeof IdInputSchema>;

/**
 * MCP list_versions. `cursor` is the result's nextCursor: the REST versions
 * cursor (`before` = the last version of the previous page), as a string.
 */
export const ListVersionsInputSchema = z.strictObject({
  id: IdSchema,
  cursor: z
    .string()
    .regex(
      /^[1-9][0-9]{0,14}$/,
      "cursor must be a nextCursor from list_versions",
    )
    .optional(),
  /** Optional explicit page size (up to 20); omitted pages stay under 10 KiB (#3473). */
  limit: z.number().int().min(1).max(VERSIONS_PAGE_SIZE).optional(),
});
export type ListVersionsInput = z.infer<typeof ListVersionsInputSchema>;

export const RestoreVersionInputSchema = z.strictObject({
  id: IdSchema,
  version: z.number().int().min(1),
});
export type RestoreVersionInput = z.infer<typeof RestoreVersionInputSchema>;

/**
 * edit_doc (#1100, #6150): small anchored operations (quote-based or 0-based
 * `tableIndex` for whole tables) on a doc, applied through its room. The
 * operations are validated by @oa/doc-ops (too_many_ops, invalid_op,
 * quote_not_found, ...), so here each is only an object.
 */
export const EditDocBodySchema = z.strictObject({
  ops: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
  expectedVersion: z.number().int().min(1).optional(),
  /**
   * #4142: when true, writes tracked `suggestionInsert` / `suggestionDelete`
   * marks instead of direct edits and creates paired Comments sidebar cards
   * for Accept / Reject.
   */
  suggest: z.boolean().optional(),
});
export type EditDocBody = z.infer<typeof EditDocBodySchema>;

export const EditDocInputSchema = EditDocBodySchema.extend({ id: IdSchema });
export type EditDocInput = z.infer<typeof EditDocInputSchema>;

/** edit_doc's result: the version the edit sits on, the doc's stored bytes, and what each operation changed. */
export interface EditDocResult {
  ok?: true;
  id: string;
  /** The artifact's current version. Edits show in the next saved version. */
  version: number;
  bytes: number;
  applied: number;
  /** A version saved first, because people had unsaved edits. */
  savedVersion?: number;
  changes: unknown[];
  /** True when applied as tracked suggestions (`suggest: true`, #4142). */
  suggested?: boolean;
  /** Suggestion IDs created when `suggest: true` (#4142). */
  suggestionIds?: string[];
  /** Paired Comments sidebar thread IDs created when `suggest: true` (#4142). */
  threadIds?: string[];
}

export const ShareArtifactInputSchema = ShareInputSchema.extend({
  id: IdSchema,
});
export type ShareArtifactInput = z.infer<typeof ShareArtifactInputSchema>;

export const UnshareInputSchema = z.strictObject({
  id: IdSchema,
  email: z.string().email(),
});
export type UnshareInput = z.infer<typeof UnshareInputSchema>;

export const SetVisibilityInputSchema = z.strictObject({
  id: IdSchema,
  visibility: VisibilitySchema,
  /** #681: who may change live data. Wins over allowAnonymousWrites. */
  dataWriters: DataWritersSchema.optional(),
  /** Deprecated (#681): see resolveDataWriters. */
  allowAnonymousWrites: z.boolean().optional(),
});
export type SetVisibilityInput = z.infer<typeof SetVisibilityInputSchema>;

/** What an agent says it is doing, shown on its presence card. */
const ActivitySchema = z.string().max(PRESENCE_ACTIVITY_MAX).optional();

const dataTarget = { id: IdSchema, collection: DataNameSchema };

export const ArtifactDataGetInputSchema = z.strictObject({
  ...dataTarget,
  docId: DataNameSchema,
  activity: ActivitySchema,
});
export type ArtifactDataGetInput = z.infer<typeof ArtifactDataGetInputSchema>;
export const ArtifactDataListInputSchema = z.strictObject({
  ...dataTarget,
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  activity: ActivitySchema,
});
export type ArtifactDataListInput = z.infer<typeof ArtifactDataListInputSchema>;
export const ArtifactDataQueryInputSchema = z.strictObject({
  ...dataTarget,
  query: DataQuerySchema,
  activity: ActivitySchema,
});
export type ArtifactDataQueryInput = z.infer<
  typeof ArtifactDataQueryInputSchema
>;
export const ArtifactDataSetInputSchema = z.strictObject({
  ...dataTarget,
  docId: DataNameSchema,
  data: DataSetBodySchema,
  activity: ActivitySchema,
});
export type ArtifactDataSetInput = z.infer<typeof ArtifactDataSetInputSchema>;
export const ArtifactDataUpdateInputSchema = z.strictObject({
  ...dataTarget,
  docId: DataNameSchema,
  patch: DataPatchBodySchema,
  activity: ActivitySchema,
});
export type ArtifactDataUpdateInput = z.infer<
  typeof ArtifactDataUpdateInputSchema
>;
export const ArtifactDataDeleteInputSchema = z.strictObject({
  ...dataTarget,
  docId: DataNameSchema,
  activity: ActivitySchema,
});
export type ArtifactDataDeleteInput = z.infer<
  typeof ArtifactDataDeleteInputSchema
>;

/** Where a windowed `content` sits in the whole text (#5664). Lines count from 1, offsets are UTF-16 characters from 0, `endOffset` is exclusive. */
export const TextWindowSchema = z.object({
  /** "chars" when the window starts or ends inside a line. */
  mode: z.enum(["lines", "chars"]),
  view: z.enum(["raw", "text"]),
  startLine: z.number().int(),
  endLine: z.number().int(),
  totalLines: z.number().int(),
  startOffset: z.number().int(),
  endOffset: z.number().int(),
  totalChars: z.number().int(),
  truncated: z.boolean(),
  hasMore: z.boolean(),
});
export type TextWindow = z.infer<typeof TextWindowSchema>;

/** One page of `find` matches (#5664). Each hit's `content` is the exact text at its offsets. */
export const TextSearchSchema = z.object({
  view: z.enum(["raw", "text"]),
  query: z.string(),
  hasMore: z.boolean(),
  hits: z.array(
    z.object({
      /** Index of the hit's first match among all matches, from 0. */
      matchIndex: z.number().int(),
      /** Matches this hit covers: nearby ones share their context. */
      matches: z.number().int(),
      /** Line of the first match. */
      line: z.number().int(),
      startLine: z.number().int(),
      endLine: z.number().int(),
      startOffset: z.number().int(),
      endOffset: z.number().int(),
      content: z.string(),
    }),
  ),
});
export type TextSearch = z.infer<typeof TextSearchSchema>;

export const GetArtifactResultSchema = z.object({
  artifact: ArtifactSummarySchema,
  version: VersionInfoSchema,
  content: z.string().optional(),
  downloadUrl: z.string().optional(),
  matches: z.number().int().min(0).optional(),
  returnedMatches: z.number().int().min(0).optional(),
  search: TextSearchSchema.optional(),
  window: TextWindowSchema.optional(),
  nextCursor: z.string().optional(),
  /** #4363: the page's attachments as the caller may see them. */
  attachments: z.array(AttachmentItemSchema).optional(),
});
export type GetArtifactResult = z.infer<typeof GetArtifactResultSchema>;

/** Supported paper sizes for server-side PDF export (#3996). */
export const PdfPageFormatSchema = z.enum(["Letter", "A4"]);
export type PdfPageFormat = z.infer<typeof PdfPageFormatSchema>;

/** REST body for POST R.artifactPdf(id) (#3996). */
export const PdfExportInputSchema = z.object({
  version: z.number().int().min(1).optional(),
  format: PdfPageFormatSchema.optional(),
  landscape: z.boolean().optional(),
});
export type PdfExportInput = z.infer<typeof PdfExportInputSchema>;

export const SignaturePartyInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email().max(320),
  role: z.string().trim().min(1).max(80).default("signer"),
  org: z.string().trim().max(200).nullable().optional(),
});

export const CreateSignatureRequestSchema = z.object({
  version: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  message: z.string().trim().max(4000).nullable().optional(),
  consentTextVersion: z.string().trim().min(1).max(80).optional(),
  supersedesRequestId: z.string().trim().min(1).max(64).optional(),
  parties: z.array(SignaturePartyInputSchema).min(1).max(25),
});

export type CreateSignatureRequestInput = z.infer<
  typeof CreateSignatureRequestSchema
>;

export const RequestSignaturesToolInputSchema =
  CreateSignatureRequestSchema.pick({
    version: true,
    title: true,
    message: true,
    parties: true,
  })
    .partial({ parties: true })
    .extend({ id: IdSchema });

export const SigningStatusToolInputSchema = IdInputSchema.extend({
  version: z.number().int().min(1).optional(),
});

export const WithdrawSignatureRequestToolInputSchema = IdInputSchema.extend({
  requestId: IdSchema,
});

/** MCP tool input for download_pdf (#3996). */
export const DownloadPdfToolInputSchema = z.object({
  id: IdSchema,
  version: z.number().int().min(1).optional(),
  format: PdfPageFormatSchema.optional(),
  landscape: z.boolean().optional(),
});
export type DownloadPdfToolInput = z.infer<typeof DownloadPdfToolInputSchema>;

/** Result of POST R.artifactPdf(id) and download_pdf MCP tool (#3996). */
export const PdfExportResultSchema = z.object({
  url: z.string(),
  expiresAt: z.string(),
  artifactId: IdSchema,
  version: z.number().int().min(1),
  format: PdfPageFormatSchema,
  landscape: z.boolean(),
});
export type PdfExportResult = z.infer<typeof PdfExportResultSchema>;

/**
 * #4263 append_upload_chunk: one ordered piece of an upload made with
 * create_upload, for clients with no shell to curl -T from. Chunks go in
 * index order from 0; `final: true` on the last one joins them into the
 * upload, which publish_artifact then takes as { uploadId }.
 */
export const AppendUploadChunkInputSchema = z.strictObject({
  uploadId: IdSchema,
  /** 0 for the first chunk, then 1, 2 ... with no gaps and no repeats. */
  index: z
    .number()
    .int()
    .min(0)
    .max(LIMITS.uploadChunksMax - 1),
  /** The chunk: base64 (encoding "base64", the default) or plain UTF-8 text (encoding "utf8"). At most 96 KiB once decoded. */
  data: z
    .string()
    .min(1)
    .max(Math.ceil((LIMITS.uploadChunkBytes * 4) / 3) + 8),
  encoding: z.enum(["base64", "utf8"]).default("base64"),
  /** true on the last chunk: the server joins the chunks and the upload is ready to publish. */
  final: z.boolean().optional(),
});
export type AppendUploadChunkInput = z.infer<
  typeof AppendUploadChunkInputSchema
>;
/** What append_upload_chunk returns. */
export const UploadChunkResultSchema = z.object({
  uploadId: IdSchema,
  index: z.number().int(),
  /** The index the next chunk must have; absent once the upload is complete. */
  nextIndex: z.number().int().optional(),
  receivedBytes: z.number().int(),
  complete: z.boolean(),
});
export type UploadChunkResult = z.infer<typeof UploadChunkResultSchema>;

export const CreateUploadInputSchema = UploadCreateInputSchema;
export type CreateUploadInput = UploadCreateInput;

// ---- Passkeys (#2263) ----

const b64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/, "base64url");

/** A WebAuthn assertion (PublicKeyCredential.toJSON() of credentials.get()), strict and size-capped. */
export const PasskeyAssertionSchema = z.strictObject({
  id: b64url(1400),
  rawId: b64url(1400),
  type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).nullish(),
  clientExtensionResults: z.record(z.string(), z.unknown()).optional(),
  response: z.strictObject({
    clientDataJSON: b64url(2048),
    authenticatorData: b64url(1024),
    signature: b64url(1024),
    userHandle: b64url(256).nullish(),
  }),
});
export type PasskeyAssertion = z.infer<typeof PasskeyAssertionSchema>;

/** A WebAuthn registration (credentials.create() as JSON), strict and size-capped. */
export const PasskeyCredentialSchema = z.strictObject({
  id: b64url(1400),
  rawId: b64url(1400),
  type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).nullish(),
  clientExtensionResults: z.record(z.string(), z.unknown()).optional(),
  response: z.strictObject({
    clientDataJSON: b64url(2048),
    attestationObject: b64url(8192),
    transports: z.array(z.string().max(32)).max(8).optional(),
    publicKey: b64url(1024).nullish(),
    publicKeyAlgorithm: z.number().int().nullish(),
    authenticatorData: b64url(2048).nullish(),
  }),
});
export type PasskeyCredential = z.infer<typeof PasskeyCredentialSchema>;

export const PasskeySchema = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  /** When it may first confirm a pick or a change (createdAt + 24 h). */
  usableAt: z.string(),
  usable: z.boolean(),
  /** A removal asked for by re-auth alone is pending until then; null when none. */
  removesAt: z.string().nullable(),
});
export type Passkey = z.infer<typeof PasskeySchema>;

/** POST R.passkeyRegisterBegin: required when the member already has a usable passkey. */
export const PasskeyRegisterBeginBodySchema = z
  .strictObject({ assertion: PasskeyAssertionSchema.optional() })
  .optional();

export const PasskeyRegisterBodySchema = z.strictObject({
  credential: PasskeyCredentialSchema,
  label: z.string().trim().min(1).max(60).optional(),
});
export type PasskeyRegisterBody = z.infer<typeof PasskeyRegisterBodySchema>;

export const PasskeyRemoveBodySchema = z
  .strictObject({ assertion: PasskeyAssertionSchema.optional() })
  .optional();

const PasskeySwitchesShape = {
  merge: z.boolean(),
  deploy: z.boolean(),
  delete: z.boolean(),
  share: z.boolean(),
  public: z.boolean(),
  command: z.boolean(),
};
const PasskeySwitches = z.strictObject(PasskeySwitchesShape);

/** PATCH R.passkeySettings and POST R.passkeySettingsChallenge: the full new state. */
export const PasskeySettingsPatchSchema = z.strictObject({
  /** One switch per action: on asks for a passkey. `command` is locked on (false is 400). */
  actions: PasskeySwitches,
  /** Ask for a passkey on every pick, whatever it names. */
  everyPick: z.boolean(),
  /** Required (PATCH only) when this turns any switch off. */
  assertion: PasskeyAssertionSchema.optional(),
});
export type PasskeySettingsPatch = z.infer<typeof PasskeySettingsPatchSchema>;

export const PasskeySettingsSchema = z.object({
  actions: z.object(PasskeySwitchesShape),
  everyPick: z.boolean(),
  /** Switches that can not be turned off. */
  locked: z.array(z.literal("command")),
  /** False: the switches show but can not be used ("Add a passkey to use these"). */
  hasPasskey: z.boolean(),
  /** True once a passkey is old enough to confirm. */
  hasUsablePasskey: z.boolean(),
});
export type PasskeySettings = z.infer<typeof PasskeySettingsSchema>;

/** The WebAuthn options JSON a challenge route returns. */
export const PasskeyChallengeSchema = z.object({
  options: z.record(z.string(), z.unknown()),
  expiresAt: z.string(),
});
export type PasskeyChallenge = z.infer<typeof PasskeyChallengeSchema>;

/** GET R.loginSettings (#2520). */
export const LoginSettingsSchema = z.object({
  /** The login domains (AUTH_DOMAINS). */
  domains: z.array(z.string()),
  /** Anyone at a login domain can join (AUTH_DOMAIN_JOIN). */
  autoJoin: z.boolean(),
  /** The caller may change these here. */
  editable: z.boolean(),
  /** The domain the owner could add now: their token hd at their last Google login; null for a Gmail owner. */
  provable: z.string().nullable(),
  /** Active people whose address is in the login domains, however they came in (invited, joined or shared). */
  joined: z.number().int().nonnegative(),
  /** The caller has answered the first-invite question (per person). */
  firstInviteSeen: z.boolean(),
  /** A change was accepted and is still being applied. */
  applying: z.boolean().optional(),
  /**
   * #2580: the most members the domain join fills; past it, new people at
   * the domains need an invite. Null: none set yet (the server sets the
   * default, members + SEAT_LIMIT_HEADROOM, when the join is next used).
   */
  seatLimit: z.number().int().positive().nullable(),
  /** #2580: members billed now (owner, admins, members who have logged in). */
  members: z.number().int().nonnegative(),
  /** #3087: per-instance link-only sign-in providers (configured in env and enabled in settings). */
  providers: z
    .object({
      microsoft: z.object({ configured: z.boolean(), enabled: z.boolean() }),
      github: z.object({ configured: z.boolean(), enabled: z.boolean() }),
      apple: z.object({ configured: z.boolean(), enabled: z.boolean() }),
    })
    .optional(),
});
export type LoginSettings = z.infer<typeof LoginSettingsSchema>;

/** #2580: the largest seat limit an owner can set. */
export const SEAT_LIMIT_MAX = 100_000;
/** #2580: the default seat limit is the member count plus this. */
export const SEAT_LIMIT_HEADROOM = 10;
const SeatLimit = z.number().int().min(1).max(SEAT_LIMIT_MAX);

/** PUT R.loginSettings body. `seatLimit` (#2580) is set with the join. */
export const LoginSettingsPutSchema = z.strictObject({
  autoJoin: z.boolean(),
  domains: z.array(z.string().min(1).max(253)).max(20),
  seatLimit: SeatLimit.optional(),
});
export const LoginProviderPutSchema = z.strictObject({
  provider: z.enum(["microsoft", "github", "apple"]),
  enabled: z.boolean(),
});
export type LoginProviderPut = z.infer<typeof LoginProviderPutSchema>;
export type LoginSettingsPut = z.infer<typeof LoginSettingsPutSchema>;

/** PUT R.loginSeatLimit body (#2580): the owner changes the limit alone. */
export const LoginSeatLimitPutSchema = z.strictObject({
  seatLimit: SeatLimit,
});
export type LoginSeatLimitPut = z.infer<typeof LoginSeatLimitPutSchema>;

/** #3313: one custom-domain site, as GET /api/v1/sites lists it. */
export const SiteSchema = z.object({
  host: z.string(),
  artifactId: z.string(),
  mode: z.enum(["single", "hub"]),
  /** #3313: whether crawlers may index this site (default true). */
  robotsIndex: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Site = z.infer<typeof SiteSchema>;

/**
 * PUT R.site(host) (#3313): the artifact the host serves, and how. `single`
 * serves one multi-file HTML artifact; `hub` serves a Site Hub artifact.
 */
export const SitePutSchema = z.strictObject({
  artifactId: z.string(),
  mode: z.enum(["single", "hub"]),
  /** Absent keeps the site's current answer; a new site defaults to true. */
  robotsIndex: z.boolean().optional(),
});
export type SitePut = z.infer<typeof SitePutSchema>;

/** #3999: curated safe emoji allowlist for comment reactions. */
export const COMMENT_REACTION_EMOJIS = [
  "👍",
  "👀",
  "✅",
  "🎉",
  "❤️",
  "🚀",
  "🤔",
  "👎",
] as const;
export type CommentReactionEmoji = (typeof COMMENT_REACTION_EMOJIS)[number];
export const CommentReactionEmojiSchema = z.enum(COMMENT_REACTION_EMOJIS);

/** Maximum number of actor names returned per emoji reaction pill. */
export const COMMENT_REACTION_ACTORS_CAP = 20;

export const CommentReactionActorSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type CommentReactionActor = z.infer<typeof CommentReactionActorSchema>;

export const CommentReactionSchema = z.object({
  emoji: CommentReactionEmojiSchema,
  count: z.number().int().min(1),
  reactedByMe: z.boolean(),
  actors: z.array(CommentReactionActorSchema).max(COMMENT_REACTION_ACTORS_CAP),
});
export type CommentReaction = z.infer<typeof CommentReactionSchema>;

/** POST R.commentReactions body (#3999). */
export const ToggleReactionBodySchema = z.strictObject({
  emoji: CommentReactionEmojiSchema,
});
export type ToggleReactionBody = z.infer<typeof ToggleReactionBodySchema>;

/** POST R.commentReactions response (#3999). */
export const ToggleReactionResultSchema = z.object({
  threadId: z.string(),
  commentId: z.string(),
  emoji: CommentReactionEmojiSchema,
  reacted: z.boolean(),
  reactions: z.array(CommentReactionSchema).optional(),
});
export type ToggleReactionResult = z.infer<typeof ToggleReactionResultSchema>;
