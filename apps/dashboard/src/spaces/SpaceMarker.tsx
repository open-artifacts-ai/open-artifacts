// Only shared roots need a marker in the cross-space Library.
// Also the interim visibility hints (Design, 2026-10-22): Team is everyone at
// the org who isn't a guest; Private in a shared space is the space's people.
import type { Visibility } from "@oa/shared";
import type { SpaceRef } from "../api/contract";
import { META } from "../library/ui";
import { sharedSpaceName } from "./label";

/** What a visibility means here, or null when the label says it all. */
export const visibilityHint = (
  v: Visibility,
  space: Pick<SpaceRef, "kind" | "name"> | undefined,
  org: string,
): string | null => {
  if (!space) return null; // self-hosted: no spaces, no hints
  // Design D6 section 9: Private names the space, Team the org.
  // #2509: the badge already reads the org's name; the hint is Share's line.
  if (v === "team") return `Every member of ${org} can open it.`;
  if (v === "public") return "Anyone with the link, no login";
  return space.kind === "shared"
    ? `People with access to ${space.name}, and anyone you add`
    : "Only you, and anyone you add";
};

export function SpaceMarker({ space }: { space?: SpaceRef }) {
  if (space?.kind !== "shared") return null;
  return (
    <span
      data-space-marker=""
      title={sharedSpaceName(space.name)}
      className={`inline-flex h-[18px] max-w-[160px] items-center truncate rounded-sm bg-[var(--oa-surface-2)] px-[6px] font-medium ${META}`}
    >
      {sharedSpaceName(space.name)}
    </span>
  );
}
