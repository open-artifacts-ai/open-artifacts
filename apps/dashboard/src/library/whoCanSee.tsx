// #3292 S4: Library "Who can see" filter chips and row/card labels.
import type { ArtifactSummary, AudienceFilter } from "@oa/shared";
import {
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import type { ReactNode } from "react";
import { useMe } from "../auth/useMe";
import { sharedSpaceName } from "../spaces/label";
import { visibilityHint } from "../spaces/SpaceMarker";

const ALL = "__all";

const glyph = (d: ReactNode) => (
  <svg
    viewBox="0 0 16 16"
    width={11}
    height={11}
    aria-hidden="true"
    className="flex-none fill-none stroke-current [stroke-linecap:round] [stroke-linejoin:round] [stroke-width:1.5]"
  >
    {d}
  </svg>
);

const ICON = {
  lock: (
    <>
      <rect x="3" y="7" width="10" height="7" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </>
  ),
  people: (
    <>
      <circle cx="6" cy="6" r="2.5" />
      <path d="M1.5 13.5c.5-2.5 2.3-3.8 4.5-3.8s4 1.3 4.5 3.8M11 3.8a2.3 2.3 0 0 1 0 4.4M12.5 10c1.2.6 1.8 1.8 2 3.5" />
    </>
  ),
  globe: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M2 8h12M8 2c1.8 2 2.6 4 2.6 6S9.8 12 8 14M8 2C6.2 4 5.4 6 5.4 8S6.2 12 8 14" />
    </>
  ),
} as const;

export function teamChipLabel(org: string): string {
  const name = org.trim();
  return name ? `Anyone in ${name}` : "Anyone in your team";
}

/**
 * Exact "Who can see" label for a page in Library, Grid, Archived, and Search:
 * - public: "Anyone with the link"
 * - team: "Anyone in <team> with the link" (fallback: "Anyone in your team with the link")
 * - private in shared space: <space.name>
 * - private personal, sharer with N >= 1 direct shares: "Shared with N"
 * - private personal, non-sharer (server omits shareCount): "Shared"
 * - private personal, 0 shares: "Only me"
 */
export function whoCanSeeLabel(
  a: Pick<
    ArtifactSummary,
    "visibility" | "space" | "shareCount" | "owner" | "can"
  >,
  org: string,
  meId?: string,
): string {
  if (a.visibility === "public") return "Anyone with the link";
  if (a.visibility === "team") {
    const name = org.trim();
    return name
      ? `Anyone in ${name} with the link`
      : "Anyone in your team with the link";
  }
  if (a.space?.kind === "shared") return sharedSpaceName(a.space.name);
  const nonSharer =
    a.can?.share === false || (meId !== undefined && a.owner.id !== meId);
  if (typeof a.shareCount === "number") {
    if (a.shareCount > 0) return `Shared with ${a.shareCount}`;
    return nonSharer ? "Shared" : "Only me";
  }
  return nonSharer ? "Shared" : "Only me";
}

function badgeMeta(
  a: Pick<
    ArtifactSummary,
    "visibility" | "space" | "shareCount" | "owner" | "can"
  >,
  label: string,
): { tone: string; icon: ReactNode } {
  if (a.visibility === "public") {
    return {
      tone: "bg-[var(--oa-success-soft)] text-[var(--oa-success-fg)]",
      icon: ICON.globe,
    };
  }
  if (a.visibility === "team") {
    return {
      tone: "bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]",
      icon: ICON.people,
    };
  }
  return {
    tone: "bg-[var(--oa-sunken)] text-[var(--oa-text-2)]",
    icon: label === "Only me" ? ICON.lock : ICON.people,
  };
}

export function WhoCanSeeBadge({
  artifact: a,
  org,
  meId,
}: {
  artifact: ArtifactSummary;
  org?: string;
  meId?: string;
}) {
  const me = useMe();
  const resolvedOrg =
    org ?? (me.status === "authed" ? me.me.instance.name : "");
  const resolvedMeId =
    meId ?? (me.status === "authed" ? me.me.user.id : undefined);
  const label = whoCanSeeLabel(a, resolvedOrg, resolvedMeId);
  const { tone, icon } = badgeMeta(a, label);
  const hint = visibilityHint(a.visibility, a.space, resolvedOrg);

  const pill = (
    <span
      data-who-can-see=""
      title={hint ? undefined : label}
      className={`inline-flex h-[20px] max-w-full min-w-0 items-center gap-[var(--oa-space-1)] rounded-[var(--oa-radius-sm)] px-[6px] text-[length:var(--oa-text-xs)] leading-none font-medium whitespace-nowrap ${tone}`}
    >
      {glyph(icon)}
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );

  if (!hint) return pill;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex max-w-full min-w-0">{pill}</span>
        </TooltipTrigger>
        <TooltipContent>{hint}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

const CHIP =
  "h-7 rounded-full border border-input bg-background px-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] font-normal text-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=on]:border-transparent data-[state=on]:bg-[var(--oa-accent)] data-[state=on]:text-[var(--oa-accent-text)] data-[state=on]:hover:bg-[var(--oa-accent)] data-[state=on]:hover:text-[var(--oa-accent-text)]";

export function WhoCanSeeChips({
  value,
  org,
  onChange,
}: {
  value: AudienceFilter | undefined;
  org: string;
  onChange: (next: AudienceFilter | undefined) => void;
}) {
  const options: { value: AudienceFilter | typeof ALL; label: string }[] = [
    { value: ALL, label: "All" },
    { value: "only_me", label: "Only me" },
    { value: "shared", label: "Shared with people" },
    { value: "team", label: teamChipLabel(org) },
    { value: "public", label: "Public" },
  ];

  return (
    <ToggleGroup
      type="single"
      spacing={2}
      aria-label="Who can see"
      value={value ?? ALL}
      onValueChange={(v) => {
        if (!v) return;
        onChange(v === ALL ? undefined : (v as AudienceFilter));
      }}
      className="flex w-full flex-wrap items-center gap-[var(--oa-space-2)]"
    >
      {options.map((o) => (
        <ToggleGroupItem key={o.value} value={o.value} className={CHIP}>
          {o.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
