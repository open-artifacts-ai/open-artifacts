import { FormatIcon } from "@oa/ui";
import type { ComponentProps, ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * The floating pill that follows the cursor during a drag (#4328, #4441).
 * Shared by the Library (FolderDndProvider) and the Memory view so the two
 * cannot drift apart.
 */
export function DragGhostPill({
  pos,
  title,
  format,
  count,
  icon,
}: {
  pos: { x: number; y: number };
  title: string;
  format: ComponentProps<typeof FormatIcon>["format"];
  /** More than one item: shown as a count chip. */
  count?: number;
  /** Replaces the format icon (Memory rows use the document icon). */
  icon?: ReactNode;
}) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      className="oa-dnd-ghost"
      data-drag-ghost=""
      aria-hidden="true"
      style={{
        left: Math.min(pos.x + 14, Math.max(8, window.innerWidth - 270)),
        top: Math.min(pos.y + 14, Math.max(8, window.innerHeight - 48)),
      }}
    >
      {icon ?? <FormatIcon format={format} size={14} decorative />}
      <span className="oa-dnd-ghost-txt">{title}</span>
      {count !== undefined && count > 1 && (
        <span className="oa-dnd-ghost-cnt" data-drag-ghost-count="">
          {count}
        </span>
      )}
    </div>,
    document.body,
  );
}
