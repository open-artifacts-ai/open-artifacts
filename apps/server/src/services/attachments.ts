import {
  ARTIFACT_ATTACHMENTS_FLAG,
  type ArtifactSummary,
  type AttachArtifactInput,
  type AttachedParentRef,
  type AttachmentItem,
  type AttachmentList,
  newId,
} from "@oa/shared";
import { type Access, authorize, type Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import {
  type AttachmentRow,
  attachmentOnlyOf,
  attachmentsOf,
  linkAttachment,
  MAX_ATTACHMENTS_PER_PAGE,
  promoteAttachment,
  readableParentsOf,
  unlinkAttachment,
} from "../page-reads/index.js";
import { apiFormat } from "./doc-format.js";

// #4363 document attachments: the service over page-reads/attachments.ts.
// Every read and write starts from authorize() on the pages involved; the
// one rule that widens access (an attachment-only page read through a parent)
// lives in auth/authz.ts loadAccess and page-reads/attachments.ts.

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** `artifacts.attachments` for this caller (Quonfig, FLAG_OVERRIDES, compiled false). */
export const isAttachmentsEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Ctx,
): Promise<boolean> =>
  (await runtimeFlags(env, flagUserOf(caller), ctx))[
    ARTIFACT_ATTACHMENTS_FLAG
  ] === true;

const notFound = () => new ApiError("not_found", "Not found");

/** 404 while the flag is off (routes gate earlier; MCP tools and uploads here). */
export async function requireAttachments(
  env: Env,
  caller: Caller,
  ctx?: Ctx,
): Promise<void> {
  if (!(await isAttachmentsEnabled(env, caller, ctx)))
    throw new ApiError(
      "not_found",
      `Feature ${ARTIFACT_ATTACHMENTS_FLAG} is disabled on this instance.`,
    );
}

const sealedRefusal = () =>
  new ApiError(
    "sealed_folder",
    "Memory pages can't hold attachments or be attached",
  );

const selfAttach = () =>
  new ApiError("bad_request", "A page can't be attached to itself", {
    path: "artifactId",
    reason: "self_attach",
  });

/**
 * The parent a caller may attach to: edit ("publish") on a live page that is
 * not a memory page. 404 for a page the caller cannot see or one in the
 * trash; 403 sealed_folder for a memory page the caller can see.
 */
export async function editableParent(
  env: Env,
  caller: Caller,
  parentId: string,
): Promise<Access> {
  const parent = await authorize(env, caller, parentId, "publish");
  if (parent.sealed) throw sealedRefusal();
  return parent;
}

/** What the caller sees of one attachment row (no title or format when they can't open it). */
function itemOf(row: AttachmentRow, accessible: boolean): AttachmentItem {
  const link = {
    artifactId: row.artifactId,
    label: row.label,
    position: row.position,
    attachedAt: row.attachedAt,
  };
  return accessible
    ? {
        ...link,
        accessible: true,
        title: row.title,
        format: row.format,
        visibility: row.visibility,
        attachmentOnly: row.attachmentOnly,
      }
    : { ...link, accessible: false };
}

/**
 * GET R.artifactAttachments: the page's live attachments for a caller who can
 * read the page (the route gate checked "view"). An attached page is
 * accessible when the caller has their own access to it, or it is
 * attachment-only and the caller reads this page on their own (one hop: an
 * inherited read of this page passes nothing on) while it is live and not
 * archived. Anything else is a stub with the link's own fields only; a
 * memory page the caller cannot open is left out.
 */
export async function listAttachments(
  env: Env,
  caller: Caller,
  parentId: string,
): Promise<AttachmentList> {
  const parent = await authorize(env, caller, parentId, "view");
  const passesOn =
    !parent.inherited &&
    !parent.sealed &&
    parent.artifact.archived === 0 &&
    parent.artifact.deletedAt == null;
  const rows = await attachmentsOf(env, caller, parentId);
  const items: AttachmentItem[] = [];
  for (const row of rows) {
    const own = row.readable;
    if (!own && row.sealed) continue;
    items.push(itemOf(row, own || (row.attachmentOnly && passesOn)));
  }
  return { items };
}

/**
 * POST R.artifactAttachments: attach `input.artifactId` to `parentId`.
 * Needs edit on the parent and read on the attached page. Attaching an
 * attachment-only page to another parent widens who can read it, so that
 * takes the attached page's share right (its owner or a space manager), as
 * sharing it would. A Library page (attachment_only 0) only needs read: its
 * own access never changes. Neither may be a memory page.
 */
export async function attach(
  env: Env,
  caller: Caller,
  parentId: string,
  input: AttachArtifactInput,
): Promise<{ item: AttachmentItem; created: boolean }> {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Login required");
  // Edit on the parent first, so a caller without it learns nothing more.
  await editableParent(env, caller, parentId);
  if (input.artifactId === parentId) throw selfAttach();
  const child = await authorize(env, caller, input.artifactId, "view");
  if (child.sealed) throw sealedRefusal();
  if (child.artifact.attachmentOnly === 1)
    await authorize(env, caller, input.artifactId, "share");
  const r = await linkAttachment(env, {
    id: newId(),
    parentId,
    attachedId: input.artifactId,
    label: input.label ?? null,
    attachedBy: caller.user.id,
    now: new Date().toISOString(),
  });
  if (r.kind === "gone") throw notFound();
  if (r.kind === "limit")
    throw new ApiError(
      "conflict",
      `A page can hold up to ${MAX_ATTACHMENTS_PER_PAGE} attachments.`,
      { reason: "attachment_limit", limit: MAX_ATTACHMENTS_PER_PAGE },
    );
  const a = child.artifact;
  return {
    created: r.created,
    item: {
      artifactId: a.id,
      label: r.row.label,
      position: r.row.position,
      attachedAt: r.row.attachedAt,
      accessible: true,
      title: a.title,
      format: apiFormat(a.format, a.doc, a.nativeDesign, a.slides),
      visibility:
        a.visibility === "team" || a.visibility === "public"
          ? a.visibility
          : "private",
      attachmentOnly: a.attachmentOnly === 1,
    },
  };
}

/**
 * DELETE R.artifactAttachment: removes the link only (the attached page and
 * its own access stay). Needs edit on the parent; idempotent.
 */
export async function detach(
  env: Env,
  caller: Caller,
  parentId: string,
  attachedId: string,
): Promise<void> {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Login required");
  await authorize(env, caller, parentId, "publish");
  await unlinkAttachment(env, parentId, attachedId);
}

/**
 * PATCH R.artifact `{ attachmentOnly: false }`: promotes an attachment-only
 * page into the Library. Needs edit on the page (an inherited read never
 * has it). From then on only the page's own access counts.
 */
export async function promote(
  env: Env,
  caller: Caller,
  id: string,
  ctx?: Ctx,
): Promise<void> {
  if (!(await isAttachmentsEnabled(env, caller, ctx)))
    throw new ApiError("bad_request", "Invalid request body", [
      {
        code: "unrecognized_keys",
        keys: ["attachmentOnly"],
        path: [],
        message: 'Unrecognized key: "attachmentOnly"',
      },
    ]);
  const page = await authorize(env, caller, id, "publish");
  if (page.artifact.attachmentOnly === 1) await promoteAttachment(env, id);
}

/** The parents of `id` the caller can read, as backlinks. */
export async function attachedParents(
  env: Env,
  caller: Caller,
  id: string,
): Promise<AttachedParentRef[]> {
  return (await readableParentsOf(env, caller, id)).map((p) => ({
    id: p.id,
    title: p.title,
    format: p.format,
    attachedAt: p.attachedAt,
  }));
}

/**
 * Sets `attachmentOnly` and `attachedTo` (caller-readable parents only) on a
 * detail read while `artifacts.attachments` is on; leaves them absent while
 * it is off (fail closed). Last on the summary, after the pin fields, as the
 * schema orders them. A read inherited through a parent is read-only, so its
 * `can` is all false, whatever the viewer level alone would allow (the
 * server refuses every other action either way; this keeps the UI honest).
 */
export async function withAttachmentFields<
  T extends Pick<
    ArtifactSummary,
    "id" | "access" | "can" | "attachmentOnly" | "attachedTo"
  >,
>(env: Env, caller: Caller, out: T, ctx?: Ctx): Promise<T> {
  if (!(await isAttachmentsEnabled(env, caller, ctx))) return out;
  const [only, parents] = await Promise.all([
    attachmentOnlyOf(env, out.id),
    attachedParents(env, caller, out.id),
  ]);
  out.attachmentOnly = only;
  out.attachedTo = parents;
  if (only && out.can && out.access === "viewer") {
    const access = await authorize(env, caller, out.id, "view").catch(
      () => null,
    );
    if (access?.inherited)
      out.can = Object.fromEntries(
        Object.keys(out.can).map((k) => [k, false]),
      ) as typeof out.can;
  }
  return out;
}

/**
 * GET-detail and get_artifact: `attachments` of a page for the caller, while
 * the flag is on; undefined while it is off.
 */
export async function attachmentsFor(
  env: Env,
  caller: Caller,
  id: string,
  ctx?: Ctx,
): Promise<AttachmentItem[] | undefined> {
  if (!(await isAttachmentsEnabled(env, caller, ctx))) return undefined;
  return (await listAttachments(env, caller, id)).items;
}
