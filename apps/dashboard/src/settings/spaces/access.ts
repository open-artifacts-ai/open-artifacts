import type { Me } from "@oa/shared";

/** Org owners and admins. */
export const isOrgAdmin = (me: Me | null | undefined) =>
  me?.user.role === "owner" || me?.user.role === "admin";
