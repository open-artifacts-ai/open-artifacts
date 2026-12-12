// #4513: while the artifact viewer is on screen it lends the palette its own
// actions (Share, Export PDF, Copy link, Toggle comments, Version history),
// which list first, above Recent. Off, it registers nothing.
import { viewerPath } from "@oa/shared";
import { useEffect, useRef } from "react";
import { useFlag } from "../api/useFlag";
import { copyLinkFromPalette, exportPdfFromPalette } from "./actions";
import { setViewerActions, type ViewerAction } from "./store";

export type ViewerPaletteInput = {
  artifact: { id: string; title?: string | null; format: string };
  version: number;
  onShare?: () => void;
  onVersions?: () => void;
  onToggleComments?: () => void;
  commentCount?: number;
  /** Signed in as a member who may export (not a guest or anonymous viewer). */
  canExport: boolean;
};

export function useViewerPaletteActions(input: ViewerPaletteInput) {
  const on = useFlag("app.command_palette");
  const pdfFlag = useFlag("artifacts.pdf_export");
  // Always call the latest handlers without re-registering every render.
  const latest = useRef(input);
  latest.current = input;
  const { id, title, format } = input.artifact;
  const hasShare = input.onShare !== undefined;
  const hasVersions = input.onVersions !== undefined;
  const hasComments = input.onToggleComments !== undefined;
  const commentCount = input.commentCount;
  const canPdf = pdfFlag && input.canExport && format !== "design";

  useEffect(() => {
    if (!on) return;
    const actions: ViewerAction[] = [];
    if (hasShare)
      actions.push({
        id: "share",
        icon: "share",
        title: `Share "${title ?? "this page"}"`,
        sub: "Manage access, invite links, or visibility",
        run: () => latest.current.onShare?.(),
      });
    if (canPdf)
      actions.push({
        id: "pdf",
        icon: "pdf",
        title: "Export PDF",
        sub: "Download a print-ready PDF copy",
        run: () =>
          void exportPdfFromPalette(
            latest.current.artifact,
            latest.current.version,
          ),
      });
    actions.push({
      id: "link",
      icon: "link",
      title: "Copy link",
      sub: "Copy artifact URL to clipboard",
      run: () => copyLinkFromPalette(`${location.origin}${viewerPath(id)}`),
    });
    if (hasComments)
      actions.push({
        id: "comments",
        icon: "comment",
        title: "Toggle comments",
        sub:
          commentCount === undefined
            ? "Show or hide the comments"
            : `Show or hide the ${commentCount} open comment thread${commentCount === 1 ? "" : "s"}`,
        run: () => latest.current.onToggleComments?.(),
      });
    if (hasVersions)
      actions.push({
        id: "versions",
        icon: "history",
        title: "Version history",
        sub: "Inspect and restore earlier versions",
        run: () => latest.current.onVersions?.(),
      });
    setViewerActions(actions);
    return () => setViewerActions([]);
  }, [on, id, title, canPdf, hasShare, hasVersions, hasComments, commentCount]);
}

/** Renders nothing: lets the viewer register its actions below its early returns. */
export function ViewerPaletteActions(props: ViewerPaletteInput) {
  useViewerPaletteActions(props);
  return null;
}
