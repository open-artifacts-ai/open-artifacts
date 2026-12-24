import {
  type ArtifactSummary,
  type Capabilities,
  ShareSchema,
  type Visibility,
} from "@oa/shared";
import { useMembers } from "../../api/queries";
import { ShareInheritanceNotice } from "../attachments/ShareInheritanceNotice";
import type { PermissionRequestsUi } from "../permissionRequests";
import { ShareV2 } from "./ShareV2";

/**
 * #2509 General access: what each choice is called and the line under it
 * (OA Product's strings). People read these; the value stays private, team
 * or public. In a space, Restricted names who already has access.
 */
export const ACCESS = (
  v: Visibility,
  org: string,
  space: ArtifactSummary["space"],
): [string, string] =>
  v === "private"
    ? [
        "Restricted",
        space?.kind === "shared"
          ? `People with access to ${space.name}, and anyone you add.`
          : space
            ? "Only you and anyone you add can open it."
            : "Only people you add can open it.",
      ]
    : v === "team"
      ? [`Anyone at ${org}`, `Every member of ${org} can open it.`]
      : [
          "Anyone with the link",
          "No login needed. It won't appear in search engines.",
        ];

/** Trimmed, lowercased, ASCII-only email, or null. */
export const parseEmail = (raw: string) => {
  const v = raw.trim().toLowerCase();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII check
  if (!/^[\x00-\x7f]+$/.test(v)) return null;
  const r = ShareSchema.shape.email.safeParse(v);
  return r.success ? r.data : null;
};

// Shares accept only email. Only admins can resolve a member's exact
// handle, and only from the active directory, never a display name.
export function useInviteRecipient(
  value: string,
  compact: boolean,
  people: boolean,
  admin: boolean,
  domains: readonly string[],
) {
  const email = parseEmail(value);
  const lookup = compact && people && admin;
  const members = useMembers(
    undefined,
    admin && (domains.length === 0 || (people && !!email) || lookup),
  );
  const active =
    lookup && members.isSuccess
      ? members.data.filter(
          (m) =>
            m.handle &&
            m.role !== "guest" &&
            (m.status ?? "active") === "active",
        )
      : [];
  const handles = active.length > 0;
  const handle = value.trim().toLowerCase();
  const byHandle = handle.startsWith("@")
    ? active.find((m) => `@${m.handle?.toLowerCase()}` === handle)
    : undefined;
  return {
    memberList: members.data,
    handles,
    checkingHandle: lookup && handle.startsWith("@") && members.isFetching,
    typed: byHandle ? parseEmail(byHandle.email) : email,
  };
}

export function Share({
  artifact,
  usedCaps,
  permissions,
  compact = false,
}: {
  compact?: boolean;
  artifact: ArtifactSummary;
  /** #3037: the live data boxes this page's code has used (the frame's calls). */
  usedCaps?: ReadonlySet<keyof Capabilities>;
  /** #5710: the permission prompt is on; Review and one-at-a-time saves. */
  permissions?: PermissionRequestsUi;
}) {
  return (
    <>
      <ShareInheritanceNotice artifact={artifact} />
      <ShareV2
        compact={compact}
        artifact={artifact}
        usedCaps={usedCaps}
        permissions={permissions}
      />
    </>
  );
}
