import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";

export function SharedBreadcrumb() {
  return (
    <>
      <Link to="/" className="shrink-0 hover:text-foreground">
        Shared folders
      </Link>
      <ChevronRight className="size-3.5 flex-none" aria-hidden="true" />
    </>
  );
}

export function folderCountLabel(folders: number, artifacts: number) {
  const counts = [];
  if (folders)
    counts.push(`${folders} ${folders === 1 ? "folder" : "folders"}`);
  if (artifacts || !folders)
    counts.push(`${artifacts} ${artifacts === 1 ? "artifact" : "artifacts"}`);
  return counts.join(" · ");
}
