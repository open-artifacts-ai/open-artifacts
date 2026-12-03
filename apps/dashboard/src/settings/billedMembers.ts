import type { Member } from "@oa/shared";

/**
 * The people a Team or Business bill counts (#2580), read off the members
 * list the same way the server counts them (apps/server/src/billing/seats.ts):
 * an owner, admin or member who is active, has logged in and is not restricted.
 * Guests and people who never logged in are free.
 */
export const billedMembers = (members: readonly Member[]): number =>
  members.filter(
    (m) =>
      (m.role === "owner" || m.role === "admin" || m.role === "member") &&
      (m.status === undefined || m.status === "active") &&
      m.lastSeenAt !== null &&
      !m.restriction,
  ).length;
