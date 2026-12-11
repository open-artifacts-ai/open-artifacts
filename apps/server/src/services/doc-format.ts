// The doc format (#1100) at the data layer. A doc is stored as one Markdown
// file (DOC_ENTRY) with format "markdown" and artifacts.doc = 1 (migration
// 0034); the API reports format "doc". Until the doc room and editor land,
// the viewer shows the stored Markdown as a markdown artifact.
//
// The rules (design "Other fields"): a doc is one file, so files, entry,
// language, capabilities and dataWriters are refused with the next step; a
// doc's versions are all docs, and other artifacts never become docs; a
// whole-content publish (content, files or edits) to an existing doc is
// use_edit_doc, so a rewrite never erases what people typed.
import {
  type ArtifactPatch,
  DOC_ENTRY,
  DOCS_NEED_PAID_MESSAGE,
  DOCS_UNAVAILABLE_MESSAGE,
  type Format,
  type PublishInput,
} from "@oa/shared";
import { decodeArtifactFormat } from "../db/artifact-format.js";
import { ApiError } from "../http/errors.js";

const bad = (path: string, reason: string, message: string) =>
  new ApiError("bad_request", message, { path, reason });

/** The format the API reports for a stored row. */
export function apiFormat(
  format: string,
  doc: number,
  nativeDesign: number,
  slides: number,
): Format {
  const logical = decodeArtifactFormat(format, nativeDesign, doc);
  if (doc === 1) return "doc";
  if (slides === 1 && nativeDesign === 0) return "slides";
  return logical;
}

/** Slides keep the existing HTML storage contract; identity is versioned separately. */
export const storedFormat = (format: Format): string =>
  format === "slides" ? "html" : format;

/** A doc's sharing fields that don't apply (patch and publish): 400 bad_request with the next step. */
export function refuseDocSettings(
  p: Pick<
    ArtifactPatch,
    "capabilities" | "dataWriters" | "allowAnonymousWrites"
  >,
): void {
  if (p.capabilities !== undefined)
    throw bad(
      "capabilities",
      "doc_capabilities",
      "A doc has no capabilities: live data, viewer identity and storage are for html artifacts. Leave capabilities out, or publish html to use them.",
    );
  for (const k of ["dataWriters", "allowAnonymousWrites"] as const)
    if (p[k] !== undefined)
      throw bad(
        k,
        "doc_data_writers",
        `A doc has no live data, so ${k} doesn't apply. Leave ${k} out: who may edit a doc follows its sharing (owners and editors edit).`,
      );
}

/**
 * A new doc's input as a markdown publish: the Markdown `content` (empty when
 * absent) as DOC_ENTRY. files, entry and language are refused, as are
 * capabilities and dataWriters.
 */
export function docPlanInput(input: PublishInput): PublishInput {
  if (input.files !== undefined)
    throw bad(
      "files",
      "doc_one_file",
      'A doc is one Markdown file. Pass its text as content with format "doc", and leave files out.',
    );
  for (const k of ["entry", "language"] as const)
    if (input[k] !== undefined)
      throw bad(
        k,
        `doc_${k}`,
        `A doc has no ${k}: it is one Markdown file. Leave ${k} out and pass the Markdown as content.`,
      );
  refuseDocSettings(input);
  return {
    ...input,
    format: "markdown",
    entry: DOC_ENTRY,
    content: input.content ?? "",
  };
}

/** A publish with content, files or edits to an existing doc: 400 use_edit_doc. */
export const useEditDoc = () =>
  new ApiError(
    "use_edit_doc",
    "This artifact is a doc: change it with edit_doc { id, ops } (small anchored operations), not a whole-content publish, which would erase what people typed. To change only its title, description, visibility or comments, pass id with those and no content.",
    { path: "id", reason: "use_edit_doc" },
  );

/** format "doc" with the id of an artifact that isn't one: 400. */
export const notConvertible = () =>
  bad(
    "format",
    "doc_conversion",
    "Other artifacts never become docs. Leave id out to create a new doc from this Markdown, or publish this artifact in its own format.",
  );

/** Docs can't be created yet (DOC_SWITCH.creation is off): 400 docs_unavailable with the next step. */
export const docsUnavailable = () =>
  new ApiError("docs_unavailable", DOCS_UNAVAILABLE_MESSAGE, {
    path: "format",
    reason: "docs_unavailable",
  });

/** Docs on a self-host without Workers Paid: 400 docs_need_paid. */
export const docsNeedPaid = () =>
  new ApiError("docs_need_paid", DOCS_NEED_PAID_MESSAGE, {
    path: "format",
    reason: "docs_need_paid",
  });
