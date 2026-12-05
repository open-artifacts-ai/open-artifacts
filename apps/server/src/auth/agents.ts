import type { Member, Role } from "@oa/shared";
import { callerOf, capOfCaller, suspendedMember } from "./authz.js";
import { isGuestRole, orgCan } from "./policy.js";

/**
 * Whether `user` may act through an agent credential (a PAT or an OAuth
 * grant): members only, never a capped caller (a guest, a code session
 * outside the domains, P3's restricted). Every place a PAT or grant
 * authenticates checks this, and so does minting a PAT.
 */
export const canConnect = (user: Member) =>
  orgCan(user, "mcp.connect", {
    cap: capOfCaller(callerOf(user)),
    suspended: suspendedMember(user),
  });

/** Caller labels are closed; this does not authorize active identity reset. */
export type PostCutoffGrantCleanupPurpose =
  | "status"
  | "role-guest"
  | "erase"
  | "guest-lapse"
  | "directory"
  | "outbox";

/**
 * Grant cleanup authority after an actual canonical D1 cutoff. Deliberately
 * distinct from canConnect: suspended/erased people still need cleanup, and
 * a guest can retain status active. Actor/admin and reset authorization remain
 * in their original owners; a caller label never substitutes for a cutoff.
 */
export function grantCleanupCutoffAllowed(
  value: {
    status: string;
    role: Role;
    changed: number | null;
    erased: number | null;
    guestLapsed: number;
  },
  purpose: PostCutoffGrantCleanupPurpose,
): boolean {
  switch (purpose) {
    case "status":
    case "directory":
      return value.status !== "active" && value.changed !== null;
    case "role-guest":
      return isGuestRole(value.role);
    case "erase":
      return value.erased !== null;
    case "guest-lapse":
    case "outbox":
      return (
        isGuestRole(value.role) &&
        value.status === "removed" &&
        value.guestLapsed === 1 &&
        value.changed !== null
      );
  }
}
