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

/** The canonical target restriction for active identity-reset cleanup. */
export const identityResetCleanupTargetAllowed = (role: Role) =>
  role !== "owner";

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

/** Fixed internal alias u; canonical post-cutoff policy, never caller SQL. */
export function grantCleanupCutoffCaptureSQL(
  purpose: PostCutoffGrantCleanupPurpose,
): string {
  const valid = `u.role in ('owner','admin','member','guest') and u.status in ('active','suspended','removed')
    and typeof(u.session_epoch)='integer' and u.session_epoch between 0 and 9007199254740991
    and (u.status_changed_at is null or (typeof(u.status_changed_at)='integer' and u.status_changed_at between 0 and 9007199254740991))
    and (u.erased_at is null or (typeof(u.erased_at)='integer' and u.erased_at between 0 and 9007199254740991)) and u.guest_lapsed in (0,1)`;
  let policy: string;
  switch (purpose) {
    case "status":
    case "directory":
      policy = "u.status<>'active' and u.status_changed_at is not null";
      break;
    case "role-guest":
      policy = "u.role='guest'";
      break;
    case "erase":
      policy = "u.erased_at is not null";
      break;
    case "guest-lapse":
    case "outbox":
      policy =
        "u.role='guest' and u.status='removed' and u.guest_lapsed=1 and u.status_changed_at is not null";
      break;
    default:
      throw new Error("invalid_user_cutoff_purpose");
  }
  return `(${valid}) and (${policy})`;
}
