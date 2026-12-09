import type { Format, StoredFormat } from "@oa/shared";

/** The five values accepted by the released SQLite format CHECKs. */
export const PHYSICAL_FORMATS = [
  "html",
  "markdown",
  "code",
  "pdf",
  "image",
] as const;
export type PhysicalFormat = (typeof PHYSICAL_FORMATS)[number];

export function encodeFormat(format: Format): {
  format: PhysicalFormat;
  nativeDesign: 0 | 1;
} {
  if (format === "design") return { format: "html", nativeDesign: 1 };
  if (format === "slides") return { format: "html", nativeDesign: 0 };
  return { format: format === "doc" ? "markdown" : format, nativeDesign: 0 };
}

/** Application format without the API's Doc override. */
export function decodeArtifactFormat(
  format: string,
  nativeDesign: number,
  doc: number,
): StoredFormat {
  if (nativeDesign === 1 && format === "html" && doc === 0) return "design";
  if (nativeDesign === 0 && PHYSICAL_FORMATS.some((value) => value === format))
    return format as PhysicalFormat;
  throw new Error("Invalid artifact format storage");
}

export type VersionFormatStorage = {
  artifact_format: PhysicalFormat;
  artifact_design: number;
  artifact_doc: number;
  version_format: PhysicalFormat | null;
  version_design: number;
  version_slides?: number;
};

/** Columns for a version v joined to its artifact a. */
export const VERSION_FORMAT_STORAGE = `
  a.format as artifact_format, a.native_design as artifact_design,
  a.doc as artifact_doc, v.format as version_format, v.native_design as version_design,
  v.slides as version_slides`;

/** Keep the null sentinel on legacy ordinary versions for content cache hits. */
export function decodeVersionKind(
  artifact: StoredFormat,
  format: PhysicalFormat | null,
  nativeDesign: number,
): StoredFormat | null {
  if (artifact === "design" && nativeDesign === 1 && format === "html")
    return "design";
  if (
    artifact !== "design" &&
    nativeDesign === 0 &&
    (format === null || PHYSICAL_FORMATS.some((value) => value === format))
  )
    return format;
  throw new Error("Invalid version format storage");
}

export function decodeVersionFormat(row: VersionFormatStorage): Format {
  const artifact = decodeArtifactFormat(
    row.artifact_format,
    row.artifact_design,
    row.artifact_doc,
  );
  if (row.version_slides === 1 && row.version_design === 0) return "slides";
  return (
    decodeVersionKind(artifact, row.version_format, row.version_design) ??
    artifact
  );
}
