import type { ArtifactSummary } from "@oa/shared";
import { Paperclip } from "lucide-react";

export function ShareInheritanceNotice({
  artifact,
}: {
  artifact: ArtifactSummary;
}) {
  if (!artifact.attachmentOnly || !artifact.attachedTo?.length) return null;

  const parentTitles = artifact.attachedTo.map((p) => p.title);
  const parentList =
    parentTitles.length === 1
      ? parentTitles[0]
      : parentTitles.slice(0, -1).join(", ") +
        " and " +
        parentTitles[parentTitles.length - 1];

  return (
    <div
      data-share-inheritance=""
      className="flex items-start gap-2 rounded-lg border border-border bg-secondary/50 p-3 text-xs text-muted-foreground"
    >
      <Paperclip className="mt-px size-3.5 flex-none" aria-hidden />
      <div>
        <p className="m-0 font-medium text-foreground">
          Inherits access from parent
        </p>
        <p className="m-0 mt-1">
          Viewers of {parentList} can read this attachment. Write and edit
          access is never inherited.
        </p>
      </div>
    </div>
  );
}
