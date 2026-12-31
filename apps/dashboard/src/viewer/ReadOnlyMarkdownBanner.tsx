import { R } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { Download, Info } from "lucide-react";
import { BAR } from "./ui";

export type MarkdownReadOnlyReason = "oversized" | "companion_files";

/**
 * Muted neutral pill shown ONLY on oversized (>1.5 MB) or non-image multi-file
 * legacy Markdown backups under `docs.unify_markdown` (#6162).
 */
export function ReadOnlyPill() {
  return (
    <span
      data-readonly-pill=""
      className="inline-flex shrink-0 items-center rounded-full border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] px-1.5 py-[1px] text-[11px] font-medium leading-[1.3] text-[var(--oa-text-2)]"
    >
      Read-only
    </span>
  );
}

/**
 * #6162 Design Ruling (issuecomment-8249809374): quiet viewer banner for
 * oversized (>1.5 MB) or non-image multi-file legacy Markdown backups when
 * `docs.unify_markdown` is on. Full width above rendered prose, muted neutral
 * surface (never amber/red), no Edit/Suggest chrome, stacks action button
 * cleanly below the single sentence on mobile (390px) with compact button
 * height matching existing viewer banners.
 */
export function ReadOnlyMarkdownBanner({
  reason,
  artifactId,
  version,
  entry,
  fileCount,
}: {
  reason: MarkdownReadOnlyReason;
  artifactId: string;
  version: number;
  entry: string;
  fileCount: number;
}) {
  const isArchive = reason === "companion_files" && fileCount > 1;
  const copy =
    reason === "companion_files"
      ? "Viewing in read-only mode because this document includes companion files."
      : "Viewing in read-only mode because this file exceeds the 1.5 MB collaborative Doc limit.";
  const buttonLabel = isArchive ? "Download archive" : "Download .md";
  const href = isArchive
    ? R.versionArchive(artifactId, version)
    : R.versionFile(artifactId, version, entry);
  const downloadName = isArchive
    ? `${artifactId}-v${version}.zip`
    : (entry.split("/").pop() ?? "document.md");

  return (
    <div
      data-readonly-markdown-banner={reason}
      className="flex w-full items-center justify-between gap-x-3 gap-y-2 border-0 border-b border-[var(--oa-divider)] bg-[var(--oa-surface-2)] px-5 py-2 text-[length:var(--oa-text-xs)] text-[12.5px] leading-[1.45] text-[var(--oa-text-2)] max-[600px]:flex-col max-[600px]:items-start max-[600px]:px-4"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Info
          className="size-3.5 shrink-0 text-[var(--oa-text-2)]"
          aria-hidden="true"
        />
        <span role="status" className="min-w-0">
          {copy}
        </span>
      </div>
      <Button asChild size="xs" variant="outline" className={`${BAR} shrink-0`}>
        <a href={href} download={downloadName} data-readonly-download="">
          <Download className="size-3" aria-hidden="true" />
          {buttonLabel}
        </a>
      </Button>
    </div>
  );
}
