import { type AccessChangePreview, shareRoleLabel } from "@oa/shared";
import { ApiClientError } from "../api/client";

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

const scopePhrase = (pages: number, folders: number): string => {
  const parts: string[] = [];
  if (folders > 0) parts.push(plural(folders, "folder"));
  if (pages > 0) parts.push(plural(pages, "page"));
  return parts.length > 0 ? parts.join(" and ") : "this item";
};

/** Whether an AccessChangePreview reports any non-zero access change. */
export function hasAccessChanges(p: AccessChangePreview): boolean {
  return (
    p.gains.length > 0 ||
    p.losses.people > 0 ||
    p.roleChanges.length > 0 ||
    (p.commentReadChanges?.gained.people ?? 0) > 0 ||
    (p.commentReadChanges?.lost.people ?? 0) > 0 ||
    p.trashedOpens.people > 0 ||
    p.publicLinksLost.lost ||
    Boolean(p.guestReactivated)
  );
}

/** Plain-English summary lines for an AccessChangePreview. */
export function accessPreviewLines(p: AccessChangePreview): string[] {
  const lines: string[] = [];
  for (const g of p.gains) {
    lines.push(
      `${plural(g.people, "person", "people")} will gain ${shareRoleLabel(g.role)} access to ${scopePhrase(g.pages, g.folders)}.`,
    );
  }
  for (const rc of p.roleChanges) {
    lines.push(
      `${plural(rc.people, "person", "people")} will change from ${shareRoleLabel(rc.from)} to ${shareRoleLabel(rc.to)} on ${scopePhrase(rc.pages, rc.folders)}.`,
    );
  }
  if (p.commentReadChanges?.gained.people) {
    lines.push(
      `${plural(p.commentReadChanges.gained.people, "person", "people")} will gain comment read access on ${plural(p.commentReadChanges.gained.pages, "page")}.`,
    );
  }
  if (p.commentReadChanges?.lost.people) {
    lines.push(
      `${plural(p.commentReadChanges.lost.people, "person", "people")} will lose comment read access on ${plural(p.commentReadChanges.lost.pages, "page")}.`,
    );
  }
  if (p.losses.people > 0) {
    lines.push(
      `${plural(p.losses.people, "person", "people")} will lose access to ${scopePhrase(p.losses.pages, p.losses.folders)}.`,
    );
  }
  if (p.trashedOpens.people > 0) {
    lines.push(
      `${plural(p.trashedOpens.people, "person", "people")} would also gain access to ${scopePhrase(p.trashedOpens.pages, p.trashedOpens.folders)} currently in Trash if restored.`,
    );
  }
  if (p.publicLinksLost.lost) {
    lines.push(
      `Public links will stop working on ${plural(p.publicLinksLost.pages, "page")}.`,
    );
  }
  if (p.guestReactivated) {
    lines.push("A lapsed guest account will be reactivated.");
  }
  return lines;
}

/** Classifies folder move/share preview errors for clean inline handling. */
export function folderPreviewError(e: unknown): {
  stale: boolean;
  tooLarge: boolean;
  message: string;
} {
  if (e instanceof ApiClientError) {
    if (e.code === "preview_stale") {
      return {
        stale: true,
        tooLarge: false,
        message:
          "Access changed since this preview was generated. Refresh the preview to continue.",
      };
    }
    if (e.code === "folder_too_large") {
      return {
        stale: false,
        tooLarge: true,
        message:
          e.message ||
          "This folder has too many items for a single access change. Split it into smaller folders first.",
      };
    }
    return { stale: false, tooLarge: false, message: e.message };
  }
  return {
    stale: false,
    tooLarge: false,
    message:
      e instanceof Error ? e.message : "Something went wrong. Try again.",
  };
}

export function AccessPreviewBox({
  preview,
  heading = "Access changes",
}: {
  preview: AccessChangePreview;
  heading?: string;
}) {
  const lines = accessPreviewLines(preview);
  const changed = hasAccessChanges(preview);
  return (
    <div
      data-access-preview=""
      className="rounded-md border border-border bg-[var(--oa-surface-2)] p-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]"
    >
      <p className="m-0 font-medium text-foreground">{heading}</p>
      {changed ? (
        <ul className="mt-[var(--oa-space-2)] mb-0 list-disc space-y-1 pl-4 text-[var(--oa-text-2)]">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        <p className="mt-[var(--oa-space-1)] mb-0 text-muted-foreground">
          No access changes for this action.
        </p>
      )}
    </div>
  );
}
